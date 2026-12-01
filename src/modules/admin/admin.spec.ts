import { ConflictException, ForbiddenException, UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtSigner, PasswordHasher } from '@nestjs/authentication';
import { ADMIN_PERMISSIONS, ADMIN_ROLES, type AdminPermission } from '../../contracts/admin.contracts.js';
import { chatViolations } from '../../common/chat-violations.js';
import { moderateChat } from '../tables/chat-moderation.js';
import { SuspensionsService } from '../users/suspensions.service.js';
import { clientSource, dayKey, UserActivityService } from '../users/user-activity.service.js';
import { UsersRepository } from '../users/users.repository.js';
import { WalletService } from '../wallet/wallet.service.js';
import { AdminEconomyService } from './admin-economy.service.js';
import { AdminMetricsService } from './admin-metrics.service.js';
import { AdminAuditService } from './core/admin-audit.service.js';
import { AdminAuthGuard, RequirePermission, type AdminPrincipal } from './core/admin-auth.guard.js';
import { AdminAuthService, DEV_BOOTSTRAP_EMAIL, DEV_BOOTSTRAP_PASSWORD } from './core/admin-auth.service.js';
import { maskEmail, permissionsOf, roleHas } from './core/admin-roles.js';
import { ADMIN_AUDIENCE, adminSigningKey, AdminTokensService } from './core/admin-tokens.service.js';
import { AdminUsersRepository } from './core/admin-users.repository.js';

process.env.JWT_SECRET ??= 'unit-secret-unit-secret-unit-secret-unit-secret';

const principal = (role: AdminPrincipal['role'], email = `${role.toLowerCase()}@test`): AdminPrincipal => ({
  id: `id-${role}`,
  email,
  name: role,
  role,
  breakGlass: false,
  ip: null,
  can: (p) => roleHas(role, p),
});

describe('RBAC matrix (spec §16.1)', () => {
  it('SUPER_ADMIN has every permission; every role has dashboard.read', () => {
    expect(permissionsOf('SUPER_ADMIN')).toEqual([...ADMIN_PERMISSIONS]);
    for (const r of ADMIN_ROLES) expect(roleHas(r, 'dashboard.read')).toBe(true);
  });

  it.each<[AdminPermission, string[]]>([
    ['wallet.adjust', ['SUPER_ADMIN', 'FINANCE']],
    ['players.suspend', ['SUPER_ADMIN', 'MODERATOR']],
    ['admins.manage', ['SUPER_ADMIN']],
    ['settings.manage', ['SUPER_ADMIN', 'OPERATIONS']],
    ['support.reply', ['SUPER_ADMIN', 'SUPPORT']],
    ['moderation.act', ['SUPER_ADMIN', 'MODERATOR']],
    ['players.read', ['SUPER_ADMIN', 'OPERATIONS', 'SUPPORT', 'FINANCE', 'MODERATOR']],
  ])('%s is granted to exactly %j', (perm, roles) => {
    expect(ADMIN_ROLES.filter((r) => roleHas(r, perm))).toEqual(roles);
  });

  it('ANALYST is read-only aggregates; FINANCE has no player sanctions; SUPPORT moves no chips', () => {
    expect(permissionsOf('ANALYST')).toEqual(['dashboard.read', 'analytics.read']);
    expect(roleHas('FINANCE', 'players.suspend')).toBe(false);
    expect(roleHas('SUPPORT', 'wallet.adjust')).toBe(false);
    expect(roleHas('SUPPORT', 'rewards.grant')).toBe(false);
    expect(roleHas('SUPPORT', 'players.suspend')).toBe(false);
  });

  it('masks emails', () => {
    expect(maskEmail('jane.doe@example.com')).toBe('j***@example.com');
    expect(maskEmail(null)).toBeNull();
  });
});

describe('Admin auth', () => {
  let admins: AdminUsersRepository;
  let tokens: AdminTokensService;
  let audit: AdminAuditService;
  let auth: AdminAuthService;
  const hasher = new PasswordHasher({ logN: 10 });

  beforeEach(async () => {
    admins = new AdminUsersRepository();
    tokens = new AdminTokensService();
    audit = new AdminAuditService();
    auth = new AdminAuthService(admins, hasher, tokens, audit);
    await auth.bootstrap({ ADMIN_BOOTSTRAP_EMAIL: 'Root@PokerVerse.test', ADMIN_BOOTSTRAP_PASSWORD: 'root-password-123' });
  });

  const guard = () => new AdminAuthGuard(new Reflector(), tokens, admins);
  const ctx = (headers: Record<string, string>, handler: () => void = () => {}): ExecutionContext => {
    const req: Record<string, unknown> = { headers, ip: '127.0.0.1' };
    return {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => handler,
      getClass: () => class {},
    } as unknown as ExecutionContext;
  };

  it('bootstraps a dev SUPER_ADMIN only outside production', async () => {
    const devRepo = new AdminUsersRepository();
    const dev = new AdminAuthService(devRepo, hasher, tokens, new AdminAuditService());
    expect((await dev.bootstrap({ NODE_ENV: 'development' }))?.email).toBe(DEV_BOOTSTRAP_EMAIL);
    expect(devRepo.findByEmail(DEV_BOOTSTRAP_EMAIL)?.mustChangePassword).toBe(true);
    const prodRepo = new AdminUsersRepository();
    expect(await new AdminAuthService(prodRepo, hasher, tokens, new AdminAuditService()).bootstrap({ NODE_ENV: 'production' })).toBeNull();
    expect(prodRepo.count()).toBe(0);
    expect(DEV_BOOTSTRAP_PASSWORD).toBe('ChangeMe!2026');
  });

  it('logs in case-insensitively and returns an 8 h token with the role permissions', async () => {
    const r = await auth.login('root@pokerverse.test', 'root-password-123', null);
    expect(r.expiresIn).toBe(8 * 3600);
    expect(r.admin).toMatchObject({ role: 'SUPER_ADMIN', email: 'root@pokerverse.test' });
    const payload = JSON.parse(Buffer.from(r.accessToken.split('.')[1], 'base64url').toString()) as { aud: string; exp: number; iat: number };
    expect(payload.aud).toBe(ADMIN_AUDIENCE);
    expect(payload.exp - payload.iat).toBe(8 * 3600);
    expect(audit.where((e) => e.action === 'ADMIN_LOGIN')).toHaveLength(1);
  });

  it('answers the same 401 for unknown email, wrong password and deactivated admin, always checking a hash', async () => {
    const actor = principal('SUPER_ADMIN');
    const { admin, temporaryPassword } = await auth.create(actor, { email: 'x@test', name: 'X', role: 'SUPPORT' });
    auth.update(actor, admin.id, { active: false });
    const verify = vi.spyOn(hasher, 'verify');
    for (const [email, password] of [['nobody@x.test', 'whatever-123'], ['root@pokerverse.test', 'wrong'], ['x@test', temporaryPassword]]) {
      verify.mockClear();
      await expect(auth.login(email, password, null)).rejects.toThrow(new UnauthorizedException('Invalid email or password'));
      expect(verify).toHaveBeenCalled(); // a (dummy) hash check every time: no timing difference
    }
    verify.mockRestore();
  });

  it('guard: bearer admin token passes, permission check gives 403, player-key tokens and stale tokens give 401', async () => {
    const actor = principal('SUPER_ADMIN');
    const { admin, temporaryPassword } = await auth.create(actor, { email: 'an@test', name: 'An', role: 'ANALYST' });
    const { accessToken } = await auth.login('an@test', temporaryPassword, null);
    expect(await guard().canActivate(ctx({ authorization: `Bearer ${accessToken}` }))).toBe(true);

    const handler = () => {};
    RequirePermission('players.read')(handler);
    const denied = guard().canActivate(ctx({ authorization: `Bearer ${accessToken}` }, handler));
    await expect(denied).rejects.toBeInstanceOf(ForbiddenException);

    // Signed with the player key (JWT_SECRET) instead of the admin key → 401.
    const forged = new JwtSigner({ key: process.env.JWT_SECRET!, issuer: 'pokerverse', audience: ADMIN_AUDIENCE }).sign({ sub: admin.id, role: 'ANALYST', ver: 0 });
    await expect(guard().canActivate(ctx({ authorization: `Bearer ${forged}` }))).rejects.toBeInstanceOf(UnauthorizedException);
    expect(adminSigningKey({ JWT_SECRET: process.env.JWT_SECRET }).equals(Buffer.from(process.env.JWT_SECRET!))).toBe(false);

    // A role change revokes existing tokens.
    auth.update(actor, admin.id, { role: 'SUPPORT' });
    await expect(guard().canActivate(ctx({ authorization: `Bearer ${accessToken}` }))).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(guard().canActivate(ctx({}))).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('x-admin-key is a SUPER_ADMIN break-glass (timing-safe compare)', async () => {
    process.env.ADMIN_API_KEY = 'unit-admin-key-0123456789';
    const c = ctx({ 'x-admin-key': 'unit-admin-key-0123456789' });
    expect(await guard().canActivate(c)).toBe(true);
    const req = c.switchToHttp().getRequest<{ admin: AdminPrincipal }>();
    expect(req.admin).toMatchObject({ role: 'SUPER_ADMIN', breakGlass: true });
    await expect(guard().canActivate(ctx({ 'x-admin-key': 'unit-admin-key-WRONG-6789' }))).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('change-password needs the current one and revokes tokens; the last SUPER_ADMIN cannot be demoted', async () => {
    const root = admins.findByEmail('root@pokerverse.test')!;
    const p: AdminPrincipal = { ...principal('SUPER_ADMIN', root.email), id: root.id };
    const { accessToken } = await auth.login(root.email, 'root-password-123', null);
    await expect(auth.changePassword(p, 'nope', 'new-password-456')).rejects.toBeInstanceOf(UnauthorizedException);
    await auth.changePassword(p, 'root-password-123', 'new-password-456');
    await expect(guard().canActivate(ctx({ authorization: `Bearer ${accessToken}` }))).rejects.toBeInstanceOf(UnauthorizedException);
    expect(() => auth.update(principal('SUPER_ADMIN'), root.id, { role: 'ANALYST' })).toThrow(ConflictException);
  });
});

describe('Signup / login source tracking', () => {
  it('sanitizes x-platform / x-app-version', () => {
    expect(clientSource({ 'x-platform': ' Android ', 'x-app-version': '1.2.3' })).toMatchObject({ platform: 'ANDROID', appVersion: '1.2.3' });
    expect(clientSource({ 'x-platform': 'ios', 'x-app-version': '1.2.3-beta.1' })).toMatchObject({ platform: 'IOS', appVersion: '1.2.3-beta.1' });
    expect(clientSource({ 'x-platform': 'windows', 'x-app-version': '<script>' })).toMatchObject({ platform: 'UNKNOWN', appVersion: null });
    expect(clientSource({})).toMatchObject({ platform: 'UNKNOWN', appVersion: null });
  });

  it('keeps signupMethod when a guest links email, records linkedMethods and last login', () => {
    const a = new UserActivityService();
    let now = Date.UTC(2026, 11, 1, 10);
    a.now = () => now;
    a.recordSignup('u1', 'GUEST', { platform: 'IOS', appVersion: '2.0.0' });
    now += 3_600_000;
    a.recordLink('u1', 'EMAIL');
    a.recordLink('u1', 'EMAIL');
    a.recordLogin('u1', 'EMAIL', { platform: 'ANDROID', appVersion: '2.1.0' });
    const v = a.view({ id: 'u1', isGuest: false });
    expect(v).toMatchObject({
      signupMethod: 'GUEST',
      signupPlatform: 'IOS',
      signupAppVersion: '2.0.0',
      lastLoginMethod: 'EMAIL',
      lastLoginPlatform: 'ANDROID',
      lastLoginAppVersion: '2.1.0',
      lastLoginAt: now,
    });
    expect(v.linkedMethods).toEqual([{ method: 'EMAIL', at: now }]);
  });

  it('throttles lastSeenAt to once a minute and keeps 90 days of activity', () => {
    const a = new UserActivityService();
    const t0 = Date.UTC(2026, 0, 1);
    a.touch('u', t0);
    a.touch('u', t0 + 30_000);
    expect(a.view({ id: 'u', isGuest: true }, t0 + 30_000).lastSeenAt).toBe(t0);
    a.touch('u', t0 + 61_000);
    expect(a.view({ id: 'u', isGuest: true }, t0 + 61_000).lastSeenAt).toBe(t0 + 61_000);
    for (let d = 1; d <= 120; d++) a.touch('u', t0 + d * 86_400_000);
    expect(a.daysOf('u').size).toBeLessThanOrEqual(90);
    expect(a.daysOf('u').has(dayKey(t0))).toBe(false);
  });
});

describe('Dashboard aggregation', () => {
  it('counts players, signups by platform × method, DAU/WAU and chips', () => {
    const users = new UsersRepository();
    const activity = new UserActivityService();
    const suspensions = new SuspensionsService(users);
    const wallet = new WalletService();
    const now = Date.now();
    const a = users.create({ email: 'a@x.test', username: 'alpha', passwordHash: 'h', isGuest: false });
    const b = users.create({ email: null, username: 'bravo', passwordHash: null, isGuest: true });
    const c = users.create({ email: null, username: 'charlie', passwordHash: null, isGuest: true });
    activity.recordSignup(a.id, 'EMAIL', { platform: 'ANDROID', appVersion: '1.0.0' }, now);
    activity.recordSignup(b.id, 'GUEST', { platform: 'IOS', appVersion: null }, now);
    activity.recordSignup(c.id, 'GUEST', { platform: 'IOS', appVersion: null }, now - 3 * 86_400_000);
    wallet.apply({ userId: a.id, amount: 10_000, type: 'WELCOME_BONUS', reference: 'w', idempotencyKey: 'w:a' });
    wallet.apply({ userId: b.id, amount: 5_000, type: 'WELCOME_BONUS', reference: 'w', idempotencyKey: 'w:b' });
    suspensions.suspend({ userId: c.id, category: 'OTHER', reason: 'r', durationHours: null, by: 't' });
    const table = { humans: () => 2, spectatorCount: () => 1, config: { kind: 'CASH' }, humanChipsInPlay: () => 3_000 };
    const metrics = new AdminMetricsService(
      users,
      activity,
      suspensions,
      wallet,
      { allPurchases: () => [{ userId: a.id, productId: 'chips_small', chips: 5_000, status: 'FULFILLED', purchasedAt: now }], refundLog: [], activeVipCount: () => 1 } as never,
      { all: () => [table], handsPerMinute: () => 4, onHandFinished: () => () => {}, handsOf: () => [] } as never,
      { onlineCount: () => 2, isOnline: () => false } as never,
      { list: () => [{}, {}] } as never,
      { openTicketCount: () => 3 } as never,
    );
    const d = metrics.dashboard(now);
    expect(d.players).toMatchObject({ total: 3, guests: 2, newToday: 3, new7d: 3, banned: 1, suspended: 0 });
    expect(d.signups.today.ANDROID.EMAIL).toBe(1);
    // Signup day comes from the account's createdAt (all three created now).
    expect(d.signups.today.IOS.GUEST).toBe(2);
    expect(d.signups.last30d.IOS.GUEST).toBe(2);
    expect(d.activity).toMatchObject({ dau: 2, wau: 3, onlineNow: 2 });
    expect(d.economy).toMatchObject({ chipsInWallets: 15_000, chipsOnTables: 3_000, chipsInCirculation: 18_000, reconciliationMismatches: 0 });
    expect(d.purchases).toMatchObject({ countToday: 1, chipsToday: 5_000, byProduct7d: { chips_small: 1 } });
    expect(d.queues).toMatchObject({ openReports: 2, openTickets: 3 });
    expect(d.tables).toMatchObject({ open: 1, seatedPlayers: 2, spectators: 1 });
    expect(d.series.signups).toHaveLength(14);
    expect(d.series.signups.at(-1)!.value).toBe(3);
  });
});

describe('Wallet compensating adjustments', () => {
  const setup = () => {
    const users = new UsersRepository();
    const wallet = new WalletService();
    const audit = new AdminAuditService();
    const bus = { notify: vi.fn() };
    const economy = new AdminEconomyService(wallet, {} as never, users, { tablesOf: () => [] } as never, bus as never, audit);
    const u = users.create({ email: 'p@x.test', username: 'payee', passwordHash: null, isGuest: false });
    return { wallet, audit, economy, u };
  };

  it('is idempotent per key: one ledger row, replay returns it, other params → 409', () => {
    const { wallet, audit, economy, u } = setup();
    const fin = principal('FINANCE');
    const first = economy.adjust(fin, { userId: u.id, amount: 2_500, reason: 'Lost chips in crash', idempotencyKey: 'ticket-1234' });
    const again = economy.adjust(fin, { userId: u.id, amount: 2_500, reason: 'Lost chips in crash', idempotencyKey: 'ticket-1234' });
    expect(first.duplicate).toBe(false);
    expect(again).toMatchObject({ duplicate: true, balance: 2_500 });
    expect(again.transaction.id).toBe(first.transaction.id);
    expect(first.transaction.type).toBe('ADMIN_ADJUSTMENT');
    expect(wallet.getBalance(u.id).balance).toBe(2_500);
    expect(() => economy.adjust(fin, { userId: u.id, amount: 9_999, reason: 'Lost chips in crash', idempotencyKey: 'ticket-1234' })).toThrow(ConflictException);
    const entries = audit.where((e) => e.action === 'WALLET_ADJUST');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ actor: fin.email, actorRole: 'FINANCE', reason: 'Lost chips in crash', before: { balance: 0 }, after: expect.objectContaining({ balance: 2_500 }) });
    expect(wallet.reconcile()).toEqual([]);
  });

  it('never takes a balance below zero', () => {
    const { economy, u } = setup();
    expect(() => economy.adjust(principal('FINANCE'), { userId: u.id, amount: -1, reason: 'Clawback test', idempotencyKey: 'clawback-1' })).toThrow('Insufficient chips');
  });
});

describe('Chat violations ring buffer', () => {
  it('records only messages the filter changed', () => {
    chatViolations.clear();
    chatViolations.note('TABLE', 'u1', 't1', 'nice hand', moderateChat('nice hand'));
    chatViolations.note('TABLE', 'u1', 't1', 'oh shit', moderateChat('oh shit'));
    const list = chatViolations.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ channel: 'TABLE', original: 'oh shit', masked: 'oh ****' });
  });
});
