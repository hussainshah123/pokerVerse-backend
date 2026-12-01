import { BadRequestException, ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import { PasswordHasher, TokenService } from '@nestjs/authentication';
import { randomInt } from 'node:crypto';
import type { OAuthProvider } from '../../contracts/accounts.contracts.js';
import type { AuthResponse, MeResponse } from '../../contracts/game.contracts.js';
import { usernameProblem } from '../users/username-policy.js';
import { SuspensionsService } from '../users/suspensions.service.js';
import { UsersRepository, type User } from '../users/users.repository.js';
import { WalletService } from '../wallet/wallet.service.js';
import { UserNotifier } from '../realtime/user-notifier.service.js';
import { OAuthService } from './oauth.service.js';
import { SessionsService } from './sessions.service.js';

export const WELCOME_BONUS = 10_000;

/** `MeResponse` plus the public Player ID (extra field, backwards compatible). */
export type MeWithPlayerId = MeResponse & { playerId: string };

@Injectable()
export class AuthService {
  constructor(
    private readonly users: UsersRepository,
    private readonly wallet: WalletService,
    private readonly passwordHasher: PasswordHasher,
    private readonly tokens: TokenService,
    private readonly sessions: SessionsService,
    private readonly oauth: OAuthService,
    private readonly notifier: UserNotifier,
    private readonly suspensions: SuspensionsService,
  ) {}

  async register(email: string, username: string, password: string, device = 'Unknown device'): Promise<AuthResponse> {
    assertUsernameAllowed(username);
    const passwordHash = await this.passwordHasher.hash(password);
    const user = this.users.create({ email, username, passwordHash, isGuest: false });
    this.grantWelcome(user.id);
    return this.issue(user, 'password', device);
  }

  async guest(username?: string, device = 'Unknown device'): Promise<AuthResponse> {
    let name = username?.trim();
    if (!name || usernameProblem(name) || this.users.usernameTaken(name)) name = this.freeUsername('Player');
    const user = this.users.create({ email: null, username: name, passwordHash: null, isGuest: true });
    this.grantWelcome(user.id);
    return this.issue(user, 'guest', device);
  }

  async login(email: string, password: string, device = 'Unknown device'): Promise<AuthResponse> {
    await this.rejectIfSuspended(this.users.idByEmail(email), async (id) => {
      const hash = this.users.passwordHashOf(id);
      return !!hash && (await this.passwordHasher.verify(password, hash));
    });
    const found = this.users.findCredentials(email);
    // Always verify (dummy hash when unknown) so timing does not reveal registered emails.
    const valid = await this.passwordHasher.verify(password, found?.passwordHash);
    if (!valid || !found) throw new UnauthorizedException('Invalid email or password');
    if (this.passwordHasher.needsRehash(found.passwordHash)) {
      this.users.updatePasswordHash(found.user.id, await this.passwordHasher.hash(password));
    }
    return this.issue(found.user, 'password', device);
  }

  /**
   * Google / Apple: the account already linked to this identity, else the
   * account with the same provider-verified email (the identity gets linked),
   * else a new account with the welcome bonus.
   */
  async oauthSignIn(
    provider: OAuthProvider,
    token: string,
    opts: { nonce?: string; givenName?: string },
    device = 'Unknown device',
  ): Promise<AuthResponse> {
    const id = await this.oauth.verify(provider, token, opts.nonce);
    // The provider already proved the identity: a suspended account gets its notice, not a new account.
    await this.rejectIfSuspended(this.users.idByIdentity(provider, id.subject) ?? (id.email ? this.users.idByEmail(id.email) : null), async () => true);
    let user = this.users.findByIdentity(provider, id.subject);
    if (!user && id.email) {
      user = this.users.findByEmail(id.email);
      if (user) {
        this.users.linkIdentity(user.id, provider, id.subject);
        // The provider just proved control of the address.
        user = this.users.markEmailVerified(user.id, id.email) ?? user;
      }
    }
    if (!user) {
      const base = sanitizeBase(opts.givenName ?? id.name ?? id.email?.split('@')[0] ?? '');
      user = this.users.create({ email: id.email, emailVerified: !!id.email, username: this.freeUsername(base), passwordHash: null, isGuest: false });
      this.users.linkIdentity(user.id, provider, id.subject);
      this.grantWelcome(user.id);
    }
    return this.issue(user, provider, device);
  }

  /**
   * Adds Google/Apple sign-in to the signed-in account (idempotent). A guest
   * becomes a full account and takes the verified email when it is free.
   */
  async linkOAuth(user: User, provider: OAuthProvider, token: string, nonce?: string): Promise<User> {
    const id = await this.oauth.verify(provider, token, nonce);
    const holder = this.users.findByIdentity(provider, id.subject);
    if (holder && holder.id !== user.id) {
      throw new ConflictException({ statusCode: 409, error: 'Conflict', message: 'That account is linked to another player', code: 'IDENTITY_LINKED_ELSEWHERE' });
    }
    if (!holder) {
      // One identity per provider per account: replace a previous one.
      this.users.unlinkIdentity(user.id, provider);
      this.users.linkIdentity(user.id, provider, id.subject);
    }
    let updated = user.isGuest ? (this.users.convertGuest(user.id, id.email) ?? user) : user;
    if (id.email && updated.email === id.email && !updated.emailVerified) updated = this.users.markEmailVerified(user.id, id.email) ?? updated;
    return this.users.findById(user.id) ?? updated;
  }

  /** Removes Google/Apple sign-in, never the last way to sign in. */
  unlinkOAuth(user: User, provider: OAuthProvider): User {
    const providers = this.users.linkedProviders(user.id);
    if (!providers.includes(provider)) return user;
    const remaining = providers.filter((p) => p !== provider).length + (this.users.passwordHashOf(user.id) ? 1 : 0);
    if (remaining === 0) {
      throw new ConflictException({ statusCode: 409, error: 'Conflict', message: 'Add another way to sign in first', code: 'LAST_SIGN_IN_METHOD' });
    }
    this.users.unlinkIdentity(user.id, provider);
    return this.users.findById(user.id) ?? user;
  }

  /** Guest -> email account; same id, wallet and history. */
  async linkEmail(user: User, email: string, password: string): Promise<User> {
    if (!user.isGuest) throw new ConflictException({ statusCode: 409, error: 'Conflict', message: 'Account already has an email', code: 'ALREADY_LINKED' });
    if (this.users.findByEmail(email)) {
      throw new ConflictException({ statusCode: 409, error: 'Conflict', message: 'Email is already registered', code: 'EMAIL_TAKEN' });
    }
    const hash = await this.passwordHasher.hash(password);
    return this.users.linkEmail(user.id, email, hash);
  }

  /**
   * Suspended accounts get 403 ACCOUNT_SUSPENDED (with an appeal token) — but
   * only once `proves(id)` showed the caller owns the account; otherwise the
   * normal "invalid credentials" path runs, so nothing leaks.
   */
  private async rejectIfSuspended(id: string | null, proves: (id: string) => Promise<boolean>): Promise<void> {
    if (!id || this.users.statusOf(id) !== 'SUSPENDED') return;
    if (!this.suspensions.active(id)) return; // expired just now: lifted, continue normally
    if (await proves(id)) this.suspensions.assertNotSuspended(id);
  }

  async refresh(refreshToken: string) {
    const pair = await this.tokens.refresh(refreshToken);
    return {
      accessToken: pair.accessToken,
      refreshToken: pair.refreshToken,
      accessTokenExpiresIn: pair.expiresIn,
    };
  }

  async logout(refreshToken: string): Promise<void> {
    await this.tokens.revoke(refreshToken);
  }

  /** Every refresh-token family and every session (access tokens stop at once). */
  async logoutAll(userId: string): Promise<void> {
    await this.tokens.revokeAll(userId);
    this.sessions.revokeAllFor(userId);
    this.notifier.disconnectUser(userId);
  }

  me(user: User): MeWithPlayerId {
    return {
      id: user.id,
      playerId: user.playerId,
      username: user.username,
      email: user.email,
      avatar: user.avatar,
      level: user.level,
      xp: user.xp,
      isGuest: user.isGuest,
      wallet: this.wallet.getBalance(user.id),
    };
  }

  private grantWelcome(userId: string): void {
    this.wallet.apply({
      userId,
      amount: WELCOME_BONUS,
      type: 'WELCOME_BONUS',
      reference: 'welcome',
      idempotencyKey: `welcome:${userId}`,
    });
  }

  private freeUsername(base: string): string {
    const stem = base.slice(0, 18) || 'Player';
    let name: string;
    do name = `${stem}${randomInt(10_000, 99_999)}`;
    while (this.users.usernameTaken(name));
    return name;
  }

  private async issue(user: User, method: string, device: string): Promise<AuthResponse> {
    const sid = this.sessions.start(user.id, device, method);
    const t = await this.tokens.issue(user.id, { method, claims: { sid } });
    return {
      accessToken: t.accessToken,
      refreshToken: t.refreshToken,
      accessTokenExpiresIn: t.expiresIn,
      user: this.me(user),
    };
  }
}

/** Throws 400 with a code for invalid / reserved / profane names. */
export function assertUsernameAllowed(username: string): void {
  const problem = usernameProblem(username);
  if (!problem) return;
  const message = { INVALID: 'Username must be 3-24 letters, digits or underscores', RESERVED: 'That username is reserved', PROFANITY: 'That username is not allowed' }[problem];
  throw new BadRequestException({ statusCode: 400, error: 'Bad Request', message, code: `USERNAME_${problem}` });
}

function sanitizeBase(raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9_]/g, '').slice(0, 18);
  return clean.length >= 3 && !usernameProblem(clean) ? clean : 'Player';
}
