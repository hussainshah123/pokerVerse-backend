import { ConflictException, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Subject } from 'rxjs';
import type { OAuthProvider } from '../../contracts/accounts.contracts.js';
import { STARTER_AVATARS } from './avatars.service.js';
import { generatePlayerId } from './username-policy.js';

export interface User {
  id: string;
  /** Short public id (`PV-7K3Q9X`), unique, assigned at creation. */
  playerId: string;
  email: string | null;
  /** Proven by a code (or by Google/Apple); reset when the address changes. */
  emailVerified: boolean;
  username: string;
  avatar: string;
  /** ISO 3166-1 alpha-2 */
  country: string | null;
  /** Set by the first-run profile setup. */
  profileCompleted: boolean;
  /** Only the year is kept (age gate). */
  birthYear: number | null;
  level: number;
  xp: number;
  isGuest: boolean;
  status: 'ACTIVE' | 'SUSPENDED' | 'DELETED';
  createdAt: Date;
  lastDailyClaimAt: Date | null;
  /** Last self-service rename; `null` until the first one. */
  usernameChangedAt: Date | null;
}

interface UserRow extends User {
  passwordHash: string | null;
  /** `google:<sub>`, `apple:<sub>` */
  identities: Set<string>;
}

/**
 * In-memory user store. Mirrors the `users` table in prisma/schema.prisma;
 * swap for a Prisma-backed repository with the same surface when PostgreSQL
 * is provisioned. The password hash never leaves this class.
 */
@Injectable()
export class UsersRepository {
  private readonly byId = new Map<string, UserRow>();
  private readonly byEmail = new Map<string, string>();
  private readonly byUsername = new Map<string, string>();
  private readonly byPlayerId = new Map<string, string>();
  private readonly byIdentity = new Map<string, string>();
  /**
   * Emits the user id after an account was deleted (anonymized). Modules that
   * keep per-user state (friends, clubs, tickets, seats, invites) subscribe
   * and drop it.
   */
  readonly deletions = new Subject<string>();

  create(input: { email: string | null; username: string; passwordHash: string | null; isGuest: boolean; emailVerified?: boolean }): User {
    const email = normalizeEmail(input.email);
    const uname = input.username.trim().toLowerCase();
    if (email && this.byEmail.has(email)) throw new ConflictException('Email is already registered');
    if (this.byUsername.has(uname)) throw new ConflictException('Username is taken');
    let playerId: string;
    do playerId = generatePlayerId();
    while (this.byPlayerId.has(playerId));
    const row: UserRow = {
      id: randomUUID(),
      playerId,
      email,
      emailVerified: !!email && !!input.emailVerified,
      username: input.username.trim(),
      avatar: STARTER_AVATARS[this.byId.size % STARTER_AVATARS.length],
      country: null,
      profileCompleted: false,
      birthYear: null,
      level: 1,
      xp: 0,
      isGuest: input.isGuest,
      status: 'ACTIVE',
      createdAt: new Date(),
      lastDailyClaimAt: null,
      usernameChangedAt: null,
      passwordHash: input.passwordHash,
      identities: new Set(),
    };
    this.byId.set(row.id, row);
    if (email) this.byEmail.set(email, row.id);
    this.byUsername.set(uname, row.id);
    this.byPlayerId.set(playerId, row.id);
    return this.public(row);
  }

  /** Every active account (scheduled sweeps such as reward reminders). */
  *activeUsers(): Generator<User> {
    for (const row of this.byId.values()) if (row.status === 'ACTIVE') yield this.public(row);
  }

  /** Every account whatever its status, deleted ones included (admin lists, aggregates). */
  *allUsers(): Generator<User> {
    for (const row of this.byId.values()) yield this.public(row);
  }

  count(): number {
    return this.byId.size;
  }

  /** Account by id whatever its status (admin). */
  findAnyIncludingDeleted(id: string): User | null {
    const row = this.byId.get(id);
    return row ? this.public(row) : null;
  }

  hasPassword(id: string): boolean {
    return !!this.byId.get(id)?.passwordHash;
  }

  usernameTaken(username: string): boolean {
    return this.byUsername.has(username.trim().toLowerCase());
  }

  findById(id: string): User | null {
    const row = this.byId.get(id);
    return row && row.status === 'ACTIVE' ? this.public(row) : null;
  }

  findByPlayerId(playerId: string): User | null {
    const id = this.byPlayerId.get(playerId.trim().toUpperCase());
    return id ? this.findById(id) : null;
  }

  /** Active account with this address (any sign-in method). */
  findByEmail(email: string): User | null {
    const id = this.byEmail.get(normalizeEmail(email)!);
    return id ? this.findById(id) : null;
  }

  findByIdentity(provider: OAuthProvider, subject: string): User | null {
    const id = this.byIdentity.get(`${provider}:${subject}`);
    return id ? this.findById(id) : null;
  }

  findCredentials(email: string): { user: User; passwordHash: string } | null {
    const id = this.byEmail.get(normalizeEmail(email)!);
    const row = id ? this.byId.get(id) : undefined;
    if (!row?.passwordHash || row.status !== 'ACTIVE') return null;
    return { user: this.public(row), passwordHash: row.passwordHash };
  }

  // ----------------------------------------------- moderation (any status) --

  /** Account id holding this email, whatever its status (suspension checks at sign-in). */
  idByEmail(email: string): string | null {
    return this.byEmail.get(normalizeEmail(email)!) ?? null;
  }

  idByIdentity(provider: OAuthProvider, subject: string): string | null {
    return this.byIdentity.get(`${provider}:${subject}`) ?? null;
  }

  statusOf(id: string): User['status'] | null {
    return this.byId.get(id)?.status ?? null;
  }

  /** Public card of any non-deleted account (moderation views). */
  findAnyById(id: string): User | null {
    const row = this.byId.get(id);
    return row && row.status !== 'DELETED' ? this.public(row) : null;
  }

  /** ACTIVE <-> SUSPENDED only; deleted accounts stay deleted. */
  setStatus(id: string, status: 'ACTIVE' | 'SUSPENDED'): boolean {
    const row = this.byId.get(id);
    if (!row || row.status === 'DELETED') return false;
    row.status = status;
    return true;
  }

  /** For re-entering a password (account deletion). `null` when the account has none. */
  passwordHashOf(id: string): string | null {
    return this.byId.get(id)?.passwordHash ?? null;
  }

  linkedProviders(id: string): OAuthProvider[] {
    return [...(this.byId.get(id)?.identities ?? [])].map((i) => i.split(':')[0] as OAuthProvider);
  }

  /** Case-insensitive username prefix, active accounts only. */
  searchByUsernamePrefix(prefix: string, limit: number): User[] {
    const p = prefix.trim().toLowerCase();
    const out: User[] = [];
    for (const [name, id] of this.byUsername) {
      if (!name.startsWith(p)) continue;
      const u = this.findById(id);
      if (u) out.push(u);
    }
    return out.sort((a, b) => a.username.length - b.username.length || a.username.localeCompare(b.username)).slice(0, limit);
  }

  updatePasswordHash(id: string, hash: string): void {
    const row = this.byId.get(id);
    if (row) row.passwordHash = hash;
  }

  update(
    id: string,
    patch: Partial<Pick<User, 'level' | 'xp' | 'lastDailyClaimAt' | 'avatar' | 'country' | 'profileCompleted' | 'birthYear'>>,
  ): User | null {
    const row = this.byId.get(id);
    if (!row) return null;
    Object.assign(row, patch);
    return this.public(row);
  }

  /** Atomic check-and-set of the case-insensitive username index. */
  rename(id: string, username: string, at: Date): User {
    const row = this.byId.get(id);
    if (!row) throw new ConflictException('Account not found');
    const next = username.trim();
    const key = next.toLowerCase();
    const holder = this.byUsername.get(key);
    if (holder && holder !== id) throw new ConflictException({ message: 'Username is taken', code: 'USERNAME_TAKEN' });
    this.byUsername.delete(row.username.toLowerCase());
    this.byUsername.set(key, id);
    row.username = next;
    row.usernameChangedAt = at;
    return this.public(row);
  }

  /** Guest -> email account, keeping id, wallet and history. */
  linkEmail(id: string, email: string, passwordHash: string): User {
    const row = this.byId.get(id);
    if (!row) throw new ConflictException('Account not found');
    const key = normalizeEmail(email)!;
    const holder = this.byEmail.get(key);
    if (holder && holder !== id) throw new ConflictException({ message: 'Email is already registered', code: 'EMAIL_TAKEN' });
    if (row.email) this.byEmail.delete(row.email);
    this.byEmail.set(key, id);
    row.email = key;
    row.emailVerified = false;
    row.passwordHash = passwordHash;
    row.isGuest = false;
    return this.public(row);
  }

  /** Marks the address verified, only if it is still the account's address. */
  markEmailVerified(id: string, email: string): User | null {
    const row = this.byId.get(id);
    if (!row || row.status !== 'ACTIVE' || row.email !== normalizeEmail(email)) return null;
    row.emailVerified = true;
    return this.public(row);
  }

  /** Links a Google/Apple identity; an identity can belong to one account only. */
  linkIdentity(id: string, provider: OAuthProvider, subject: string): void {
    const row = this.byId.get(id);
    const key = `${provider}:${subject}`;
    const holder = this.byIdentity.get(key);
    if (!row || (holder && holder !== id)) throw new ConflictException('Identity already linked to another account');
    this.byIdentity.set(key, id);
    row.identities.add(key);
  }

  unlinkIdentity(id: string, provider: OAuthProvider): void {
    const row = this.byId.get(id);
    if (!row) return;
    for (const key of row.identities) {
      if (!key.startsWith(`${provider}:`)) continue;
      row.identities.delete(key);
      this.byIdentity.delete(key);
    }
  }

  /**
   * A guest who linked Google/Apple becomes a full account; it takes the
   * provider-verified email when it has none and nobody else uses it.
   */
  convertGuest(id: string, verifiedEmail: string | null): User | null {
    const row = this.byId.get(id);
    if (!row || row.status !== 'ACTIVE') return null;
    row.isGuest = false;
    const key = normalizeEmail(verifiedEmail);
    if (key && !row.email && !this.byEmail.has(key)) {
      this.byEmail.set(key, id);
      row.email = key;
      row.emailVerified = true;
    }
    return this.public(row);
  }

  /**
   * Deletes an account: strips every personal field and frees the email,
   * username and identities, but keeps the row (and its id) so immutable
   * ledger rows and hand history still point at something. Emits `deletions`.
   */
  anonymize(id: string, at = new Date()): void {
    const row = this.byId.get(id);
    if (!row || row.status === 'DELETED') return;
    if (row.email) this.byEmail.delete(row.email);
    this.byUsername.delete(row.username.toLowerCase());
    for (const i of row.identities) this.byIdentity.delete(i);
    row.identities.clear();
    row.email = null;
    row.emailVerified = false;
    row.country = null;
    row.birthYear = null;
    row.passwordHash = null;
    row.username = `deleted_${row.id.slice(0, 8)}`;
    row.avatar = STARTER_AVATARS[0];
    row.status = 'DELETED';
    row.usernameChangedAt = at;
    this.deletions.next(id);
  }

  private public(row: UserRow): User {
    const { passwordHash: _omit, identities: _ids, ...user } = row;
    return { ...user };
  }
}

function normalizeEmail(email: string | null): string | null {
  return email ? email.trim().toLowerCase().normalize('NFC') : null;
}
