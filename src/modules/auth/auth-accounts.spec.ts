import { JwksClient, JwtVerifier, PasswordHasher, TokenService, type AuthenticationStorage } from '@nestjs/authentication';
import { createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { Subject } from 'rxjs';
import type { UserNotifier } from '../realtime/user-notifier.service.js';
import { SuspensionsService } from '../users/suspensions.service.js';
import { UserActivityService } from '../users/user-activity.service.js';
import { UsersRepository } from '../users/users.repository.js';
import { WalletService } from '../wallet/wallet.service.js';
import { AuthService, WELCOME_BONUS } from './auth.service.js';
import { EmailVerificationService, VERIFY_RESEND_COOLDOWN_MS } from './email-verification.service.js';
import { DevLogMailService } from './mail.service.js';
import { APPLE_ISSUER, GOOGLE_ISSUERS, OAuthService, type OAuthVerifiers } from './oauth.service.js';
import { PasswordResetCodesService, RESET_CODE_TTL_MS } from './password-reset.service.js';
import { deviceLabel, SessionsService } from './sessions.service.js';

const SECRET = 'unit-secret-unit-secret-unit-secret-unit';

function fakeNotifier() {
  return { emit: vi.fn(), isOnline: vi.fn(() => false), disconnectUser: vi.fn(), presence: new Subject() } as unknown as UserNotifier & {
    emit: ReturnType<typeof vi.fn>;
  };
}

function tokenSetup() {
  const storage = { registerSource: vi.fn() } as unknown as AuthenticationStorage;
  const sessions = new SessionsService(storage);
  Object.defineProperty(storage, 'refreshTokens', { get: () => sessions });
  const tokens = new TokenService(storage, { accessToken: { key: SECRET, ttl: '5m' }, refreshToken: { ttl: '30d' } });
  return { sessions, tokens };
}

describe('SessionsService (refresh-token families as device sessions)', () => {
  it('tracks sign-ins per device, last use on refresh, and revocations from any path', async () => {
    const { sessions, tokens } = tokenSetup();
    const phone = sessions.start('u1', 'Pixel 8', 'password');
    const tablet = sessions.start('u1', 'iPad', 'password');
    const t1 = await tokens.issue('u1', { claims: { sid: phone } });
    const t2 = await tokens.issue('u1', { claims: { sid: tablet } });
    expect(sessions.list('u1', phone).map((s) => [s.deviceName, s.current])).toEqual(
      expect.arrayContaining([
        ['Pixel 8', true],
        ['iPad', false],
      ]),
    );

    // Revoke via sign-out of one device (TokenService.revoke -> revokeRefreshTokenFamily).
    await tokens.revoke(t2.refreshToken!);
    expect(sessions.isRevoked(tablet)).toBe(true);
    expect(sessions.list('u1').map((s) => s.id)).toEqual([phone]);

    // Revoke by id from the session list: the refresh token stops working too.
    await sessions.revokeSession('u1', phone);
    await expect(tokens.refresh(t1.refreshToken!)).rejects.toThrow();
    await expect(sessions.revokeSession('u1', phone)).rejects.toThrow('Session not found');
    await expect(sessions.revokeSession('u2', tablet)).rejects.toThrow('Session not found');

    // Sign out everywhere.
    const s3 = sessions.start('u1', 'Web', 'google');
    await tokens.issue('u1', { claims: { sid: s3 } });
    await tokens.revokeAll('u1');
    expect(sessions.list('u1')).toEqual([]);
    expect(sessions.isRevoked('unknown-sid')).toBe(false);
  });

  it('sanitizes device labels', () => {
    expect(deviceLabel(undefined)).toBe('Unknown device');
    expect(deviceLabel('  My\u0000 Phone\n ')).toBe('My Phone');
    expect(deviceLabel('x'.repeat(100))).toHaveLength(64);
  });
});

describe('PasswordResetCodesService', () => {
  async function setup() {
    const users = new UsersRepository();
    const hasher = new PasswordHasher({ logN: 10 });
    const mail = new DevLogMailService();
    const revokeAll = vi.fn(async (_userId: string) => undefined);
    const tokens = { revokeAll } as unknown as TokenService;
    const svc = new PasswordResetCodesService(users, hasher, tokens, mail);
    const user = users.create({ email: 'eve@example.com', username: 'eve', passwordHash: await hasher.hash('old password'), isGuest: false });
    return { users, hasher, mail, revokeAll, svc, user };
  }

  it('sends a single-use code, sets the password and signs out everywhere', async () => {
    const { users, hasher, mail, revokeAll, svc, user } = await setup();
    svc.request('EVE@example.com ');
    svc.request('nobody@example.com');
    await svc.settled();
    const code = mail.lastCodeFor('eve@example.com')!;
    expect(code).toMatch(/^\d{6}$/);
    expect(mail.sent.filter((m) => m.kind === 'PASSWORD_RESET')).toHaveLength(1); // unknown address: nothing sent

    await svc.reset('eve@example.com', code, 'new password 1');
    expect(await hasher.verify('new password 1', users.passwordHashOf(user.id))).toBe(true);
    expect(revokeAll).toHaveBeenCalledWith(user.id);
    await expect(svc.reset('eve@example.com', code, 'again password')).rejects.toThrow('Invalid or expired code');
  });

  it('burns the code after 5 wrong attempts, expires it, and answers unknown emails the same way', async () => {
    const { mail, svc } = await setup();
    svc.request('eve@example.com');
    await svc.settled();
    const code = mail.lastCodeFor('eve@example.com')!;
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) await expect(svc.reset('eve@example.com', wrong, 'new password 1')).rejects.toThrow('Invalid or expired code');
    await expect(svc.reset('eve@example.com', code, 'new password 1')).rejects.toThrow('Invalid or expired code');
    await expect(svc.reset('nobody@example.com', code, 'new password 1')).rejects.toThrow('Invalid or expired code');

    let now = Date.now();
    svc.now = () => now;
    svc.request('eve@example.com');
    await svc.settled();
    now += RESET_CODE_TTL_MS + 1;
    await expect(svc.reset('eve@example.com', mail.lastCodeFor('eve@example.com')!, 'new password 1')).rejects.toThrow('Invalid or expired code');
  });

  it('limits codes per address', async () => {
    const { mail, svc } = await setup();
    for (let i = 0; i < 6; i++) svc.request('eve@example.com');
    await svc.settled();
    expect(mail.sent).toHaveLength(3);
  });
});

describe('EmailVerificationService', () => {
  it('verifies with a code, enforces resend cooldown and pushes an event', async () => {
    const users = new UsersRepository();
    const mail = new DevLogMailService();
    const notifier = fakeNotifier();
    const svc = new EmailVerificationService(users, mail, notifier);
    let now = 1_000_000;
    svc.now = () => now;
    const guest = users.create({ email: null, username: 'guesty', passwordHash: null, isGuest: true });
    await expect(svc.sendCode(guest)).rejects.toMatchObject({ response: { code: 'NO_EMAIL' } });

    const u = users.create({ email: 'v@example.com', username: 'verif', passwordHash: 'h', isGuest: false });
    await svc.sendCode(u);
    await expect(svc.sendCode(u)).rejects.toMatchObject({ response: { code: 'CODE_RESEND_COOLDOWN' } });
    now += VERIFY_RESEND_COOLDOWN_MS;
    const res = await svc.sendCode(u);
    expect(res.resendAvailableAt).toBe(now + VERIFY_RESEND_COOLDOWN_MS);
    const code = mail.lastCodeFor('v@example.com', 'EMAIL_VERIFICATION')!;
    expect(() => svc.verify(u, code === '123456' ? '654321' : '123456')).toThrow('Invalid or expired code');
    const verified = svc.verify(u, code);
    expect(verified.emailVerified).toBe(true);
    expect(notifier.emit).toHaveBeenCalledWith(u.id, 'account:email-verified', expect.objectContaining({ email: 'v@example.com' }));
    await expect(svc.sendCode(verified)).rejects.toMatchObject({ response: { code: 'EMAIL_ALREADY_VERIFIED' } });
  });
});

// ---------------------------------------------------------------- OAuth --

function b64(o: unknown) {
  return Buffer.from(JSON.stringify(o)).toString('base64url');
}
function signRs256(key: KeyObject, kid: string, claims: Record<string, unknown>): string {
  const head = `${b64({ alg: 'RS256', typ: 'JWT', kid })}.${b64(claims)}`;
  return `${head}.${createSign('RSA-SHA256').update(head).sign(key).toString('base64url')}`;
}

describe('OAuth sign-in (Google / Apple ID tokens)', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const { privateKey: otherKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
  const jwks = (uri: string) => new JwksClient(uri, { fetch: (async () => new Response(JSON.stringify({ keys: [jwk] }), { headers: { 'content-type': 'application/json' } })) as typeof fetch });
  const verifiers: OAuthVerifiers = {
    google: new JwtVerifier({ jwks: jwks('https://google.test/jwks'), issuer: GOOGLE_ISSUERS, audience: ['google-client'] }),
    apple: new JwtVerifier({ jwks: jwks('https://apple.test/jwks'), issuer: APPLE_ISSUER, audience: ['com.pokerverse.app'] }),
  };
  const now = () => Math.floor(Date.now() / 1000);
  const google = (claims: Record<string, unknown>, key = privateKey) =>
    signRs256(key, 'k1', { iss: 'https://accounts.google.com', aud: 'google-client', sub: 'g-1', iat: now(), exp: now() + 600, ...claims });

  function setup(v: OAuthVerifiers = verifiers) {
    const users = new UsersRepository();
    const wallet = new WalletService();
    const { sessions, tokens } = tokenSetup();
    const auth = new AuthService(users, wallet, new PasswordHasher({ logN: 10 }), tokens, sessions, new OAuthService(v), fakeNotifier(), new SuspensionsService(users), new UserActivityService());
    return { users, wallet, auth };
  }

  it('creates an account with the welcome bonus, then signs the same identity back in', async () => {
    const { users, wallet, auth } = setup();
    const first = await auth.oauthSignIn('google', google({ email: 'Gina@Example.com', email_verified: true, given_name: 'Gina' }), {});
    expect(first.user.username).toMatch(/^Gina\d{5}$/);
    expect(first.user.email).toBe('gina@example.com');
    expect(wallet.getBalance(first.user.id).balance).toBe(WELCOME_BONUS);
    expect(users.findById(first.user.id)).toMatchObject({ emailVerified: true, isGuest: false });
    expect(users.linkedProviders(first.user.id)).toEqual(['google']);
    const again = await auth.oauthSignIn('google', google({ email: 'gina@example.com', email_verified: true }), {});
    expect(again.user.id).toBe(first.user.id);
    expect(wallet.getBalance(first.user.id).balance).toBe(WELCOME_BONUS);
  });

  it('links to an existing account by verified email only', async () => {
    const { users, auth } = setup();
    const existing = users.create({ email: 'pat@example.com', username: 'pat', passwordHash: 'h', isGuest: false });
    const linked = await auth.oauthSignIn('google', google({ sub: 'g-2', email: 'pat@example.com', email_verified: true }), {});
    expect(linked.user.id).toBe(existing.id);
    expect(users.findById(existing.id)?.emailVerified).toBe(true);
    const unverified = await auth.oauthSignIn('google', google({ sub: 'g-3', email: 'pat@example.com', email_verified: false }), {});
    expect(unverified.user.id).not.toBe(existing.id);
    expect(unverified.user.email).toBeNull();
  });

  it('verifies Apple tokens (string email_verified, hashed nonce, fullName on first sign-in)', async () => {
    const { auth } = setup();
    const { createHash } = await import('node:crypto');
    const token = signRs256(privateKey, 'k1', {
      iss: APPLE_ISSUER,
      aud: 'com.pokerverse.app',
      sub: 'a-1',
      email: 'x@privaterelay.appleid.com',
      email_verified: 'true',
      nonce: createHash('sha256').update('raw-nonce').digest('hex'),
      iat: now(),
      exp: now() + 600,
    });
    const res = await auth.oauthSignIn('apple', token, { nonce: 'raw-nonce', givenName: 'Ann' });
    expect(res.user.username).toMatch(/^Ann\d{5}$/);
    await expect(auth.oauthSignIn('apple', token, { nonce: 'other' })).rejects.toMatchObject({ status: 401 });
  });

  it('rejects bad signatures, audiences, issuers and expired tokens with 401', async () => {
    const { auth } = setup();
    for (const bad of [
      google({}, otherKey),
      google({ aud: 'someone-else' }),
      google({ iss: 'https://evil.example' }),
      google({ exp: now() - 3600 }),
      'not-a-jwt',
    ]) {
      await expect(auth.oauthSignIn('google', bad, {})).rejects.toMatchObject({ status: 401 });
    }
  });

  it('links and unlinks providers for a signed-in account, never removing the last sign-in method', async () => {
    const { users, auth } = setup();
    const guest = users.create({ email: null, username: 'guesty', passwordHash: null, isGuest: true });
    const linked = await auth.linkOAuth(guest, 'google', google({ sub: 'g-9', email: 'guest@example.com', email_verified: true }));
    expect(linked).toMatchObject({ isGuest: false, email: 'guest@example.com', emailVerified: true });
    expect(users.linkedProviders(guest.id)).toEqual(['google']);
    expect((await auth.linkOAuth(linked, 'google', google({ sub: 'g-9' }))).id).toBe(guest.id); // idempotent

    const other = users.create({ email: 'o@example.com', username: 'other', passwordHash: 'h', isGuest: false });
    await expect(auth.linkOAuth(other, 'google', google({ sub: 'g-9' }))).rejects.toMatchObject({ response: { code: 'IDENTITY_LINKED_ELSEWHERE' } });

    expect(() => auth.unlinkOAuth(linked, 'google')).toThrow('Add another way to sign in first');
    await auth.linkOAuth(other, 'google', google({ sub: 'g-10' }));
    auth.unlinkOAuth(other, 'google'); // still has a password
    expect(users.linkedProviders(other.id)).toEqual([]);
    expect(users.findByIdentity('google', 'g-10')).toBeNull();
  });

  it('answers 503 when a provider is not configured', async () => {
    const { auth } = setup({ google: null, apple: null });
    await expect(auth.oauthSignIn('apple', 'x', {})).rejects.toMatchObject({ status: 503, response: { code: 'PROVIDER_NOT_CONFIGURED' } });
  });
});
