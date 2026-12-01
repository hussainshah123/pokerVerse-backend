import { Test } from '@nestjs/testing';
import { StandardSchemaValidationPipe, type INestApplication } from '@nestjs/common';
import { PasswordHasher } from '@nestjs/authentication';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import type {
  AdminAuditEntry,
  AdminLoginResponse,
  AdminPlayerListItem,
  CreateAdminResponse,
  DashboardResponse,
  Page,
  PlayerActionResponse,
} from '../src/contracts/admin.contracts.js';
import type { AuthResponse } from '../src/contracts/game.contracts.js';

process.env.JWT_SECRET ??= 'e2e-secret-e2e-secret-e2e-secret-e2e-secret';
process.env.ADMIN_API_KEY = 'e2e-admin-key-0123456789abcdef';
process.env.ADMIN_BOOTSTRAP_EMAIL = 'root@pokerverse.test';
process.env.ADMIN_BOOTSTRAP_PASSWORD = 'Root-Password-2026!';

describe('Admin API (e2e): login → RBAC → player source → suspend → audit', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PasswordHasher)
      .useValue(new PasswordHasher({ logN: 10 }))
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('v1', { exclude: ['health', 'health/ready'] });
    app.useGlobalPipes(new StandardSchemaValidationPipe());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const login = async (email: string, password: string) =>
    (await http().post('/v1/admin/auth/login').send({ email, password }).expect(200)).body as AdminLoginResponse;

  it('runs the admin flow end to end', async () => {
    // A player signs up from an Android build.
    const player = (
      await http()
        .post('/v1/auth/register')
        .set({ 'x-platform': 'android', 'x-app-version': '1.4.2' })
        .send({ email: 'Lucky.Player@example.com', username: 'LuckyAce', password: 'correct horse' })
        .expect(201)
    ).body as AuthResponse;

    // Unauthenticated / wrong credentials / player tokens are refused.
    await http().get('/v1/admin/dashboard').expect(401);
    await http().get('/v1/admin/dashboard').set(bearer(player.accessToken)).expect(401);
    await http().post('/v1/admin/auth/login').send({ email: 'root@pokerverse.test', password: 'wrong-password' }).expect(401);
    await http().post('/v1/admin/auth/login').send({ email: 'nobody@pokerverse.test', password: 'wrong-password' }).expect(401);

    // Bootstrap SUPER_ADMIN signs in and creates an ANALYST and a MODERATOR.
    const root = await login('root@pokerverse.test', 'Root-Password-2026!');
    expect(root.admin.role).toBe('SUPER_ADMIN');
    expect(root.admin.permissions).toContain('admins.manage');
    expect((await http().get('/v1/admin/auth/me').set(bearer(root.accessToken)).expect(200)).body.email).toBe('root@pokerverse.test');

    const analystNew = (
      await http().post('/v1/admin/admins').set(bearer(root.accessToken)).send({ email: 'ana@pokerverse.test', name: 'Ana Analyst', role: 'ANALYST' }).expect(201)
    ).body as CreateAdminResponse;
    const modNew = (
      await http().post('/v1/admin/admins').set(bearer(root.accessToken)).send({ email: 'mo@pokerverse.test', name: 'Mo Moderator', role: 'MODERATOR' }).expect(201)
    ).body as CreateAdminResponse;
    expect(analystNew.admin.mustChangePassword).toBe(true);

    // ANALYST: aggregates yes, players / suspensions / admin management no.
    const analyst = await login('ana@pokerverse.test', analystNew.temporaryPassword);
    const dash = (await http().get('/v1/admin/dashboard').set(bearer(analyst.accessToken)).expect(200)).body as DashboardResponse;
    expect(dash.signups.today.ANDROID.EMAIL).toBeGreaterThanOrEqual(1);
    const denied = await http().get('/v1/admin/players').set(bearer(analyst.accessToken)).expect(403);
    expect(denied.body).toMatchObject({ code: 'ADMIN_PERMISSION_DENIED', permission: 'players.read' });
    await http().post(`/v1/admin/players/${player.user.id}/suspend`).set(bearer(analyst.accessToken)).send({ reason: 'Abusive chat at tables', durationHours: 24 }).expect(403);
    await http().get('/v1/admin/admins').set(bearer(analyst.accessToken)).expect(403);

    // MODERATOR finds the player with signup source.
    const mod = await login('mo@pokerverse.test', modNew.temporaryPassword);
    const found = (await http().get('/v1/admin/players?q=lucky&platform=ANDROID&method=EMAIL').set(bearer(mod.accessToken)).expect(200)).body as Page<AdminPlayerListItem>;
    expect(found.total).toBe(1);
    expect(found.items[0]).toMatchObject({
      userId: player.user.id,
      signupPlatform: 'ANDROID',
      signupMethod: 'EMAIL',
      signupAppVersion: '1.4.2',
      lastLoginPlatform: 'ANDROID',
      email: 'lucky.player@example.com',
      status: 'ACTIVE',
    });

    // Suspend → the player's token stops working and the account shows SUSPENDED.
    const action = (
      await http()
        .post(`/v1/admin/players/${player.user.id}/suspend`)
        .set(bearer(mod.accessToken))
        .send({ reason: 'Abusive chat at tables', durationHours: 24, category: 'ABUSIVE_CHAT' })
        .expect(200)
    ).body as PlayerActionResponse;
    expect(action).toMatchObject({ action: 'SUSPEND', status: 'SUSPENDED' });
    await http().get('/v1/wallet').set(bearer(player.accessToken)).expect(401);
    await http().post(`/v1/admin/players/${player.user.id}/suspend`).set(bearer(mod.accessToken)).send({ reason: 'x', durationHours: 24 }).expect(400);

    // MODERATOR can't read the audit log; SUPER_ADMIN sees the entry with actor, role and reason.
    await http().get('/v1/admin/audit').set(bearer(mod.accessToken)).expect(403);
    const audit = (await http().get(`/v1/admin/audit?action=PLAYER_SUSPEND&target=${player.user.id}`).set(bearer(root.accessToken)).expect(200)).body as Page<AdminAuditEntry>;
    expect(audit.items).toHaveLength(1);
    expect(audit.items[0]).toMatchObject({
      actor: 'mo@pokerverse.test',
      actorRole: 'MODERATOR',
      targetType: 'PLAYER',
      reason: 'Abusive chat at tables',
      before: { status: 'ACTIVE' },
      after: expect.objectContaining({ status: 'SUSPENDED' }),
    });

    // Break-glass key still works as SUPER_ADMIN; a deactivated admin's token stops at once.
    await http().get('/v1/admin/audit').set({ 'x-admin-key': process.env.ADMIN_API_KEY! }).expect(200);
    await http().patch(`/v1/admin/admins/${modNew.admin.id}`).set(bearer(root.accessToken)).send({ active: false }).expect(200);
    await http().get('/v1/admin/players').set(bearer(mod.accessToken)).expect(401);
  });
  it('serves every console section (break-glass key)', async () => {
    const key = { 'x-admin-key': process.env.ADMIN_API_KEY! };
    const g = (path: string, status = 200) => http().get(`/v1/admin${path}`).set(key).expect(status);
    const p = (path: string, body: object, status = 200) => http().post(`/v1/admin${path}`).set(key).send(body).expect(status);
    const guest = (await http().post('/v1/auth/guest').set({ 'x-platform': 'ios' }).send({}).expect(201)).body as AuthResponse;
    const uid = guest.user.id;

    expect((await g('/roles')).body.matrix.ANALYST).toEqual(['dashboard.read', 'analytics.read']);
    expect((await g(`/players/${uid}`)).body.player).toMatchObject({ signupPlatform: 'IOS', signupMethod: 'GUEST', isGuest: true });
    await g('/players/00000000-0000-4000-8000-000000000000', 404);
    expect((await p(`/players/${uid}/notes`, { text: 'Called about lost chips' }, 201)).body.by).toBe('break-glass');
    expect((await p(`/players/${uid}/reset-username`, { reason: 'Offensive name' })).body.username).toMatch(/^Player\d{5}$/);
    await p(`/players/${uid}/logout`, { reason: 'Account takeover report' });

    // Tables: list, detail (no hole cards), template validation, open + close.
    const tables = (await g('/tables?kind=CASH')).body;
    expect(tables.total).toBeGreaterThanOrEqual(5);
    const detail = (await g(`/tables/${tables.items[0].tableId}`)).body;
    expect(JSON.stringify(detail)).not.toMatch(/holeCards|myCards/);
    await p('/table-templates', { name: 'Bad', maxSeats: 6, smallBlind: 10, bigBlind: 30, minBuyIn: 600, maxBuyIn: 1000 }, 400);
    const tpl = (await p('/table-templates', { name: 'Admin Test', maxSeats: 6, smallBlind: 5, bigBlind: 10, minBuyIn: 200, maxBuyIn: 1000, turnSeconds: 15 }, 201)).body;
    const opened = (await p(`/table-templates/${tpl.templateId}/open`, {}, 201)).body;
    expect(opened.templateId).toBe(tpl.templateId);
    expect((await p(`/tables/${opened.tableId}/close`, { mode: 'NOW', reason: 'Testing close' })).body).toMatchObject({ closed: true });
    await g(`/tables/${opened.tableId}`, 404);
    expect((await http().patch(`/v1/admin/table-templates/${tpl.templateId}`).set(key).send({ enabled: false }).expect(200)).body.enabled).toBe(false);

    // Table design: validated, stored on the template, sent to players with the table.
    await p('/table-templates', { name: 'Bad Colour', maxSeats: 6, smallBlind: 5, bigBlind: 10, minBuyIn: 200, maxBuyIn: 1000, design: { feltColor: 'red' } }, 400);
    await p('/table-templates', { name: 'Bad Shape', maxSeats: 6, smallBlind: 5, bigBlind: 10, minBuyIn: 200, maxBuyIn: 1000, design: { shape: 'triangle' } }, 400);
    const design = { preset: 'royal', shape: 'hexagon', feltColor: '#1E90FF', railColor: '#3B1F12', trim: 'silver' };
    const designed = (await p('/table-templates', { name: 'Blue Hex Room', maxSeats: 6, smallBlind: 5, bigBlind: 10, minBuyIn: 200, maxBuyIn: 1000, seeded: true, design }, 201)).body;
    expect(designed.design).toEqual(design);
    const viewer = (await http().post('/v1/auth/guest').send({}).expect(201)).body as AuthResponse;
    const lobbyTables = (await http().get('/v1/tables').set(bearer(viewer.accessToken)).expect(200)).body as { tableId: string; name: string; design?: unknown }[];
    expect(lobbyTables.find((x) => x.name === 'Blue Hex Room')?.design).toEqual(design);
    const cleared = (await http().patch(`/v1/admin/table-templates/${designed.templateId}`).set(key).send({ design: null }).expect(200)).body;
    expect(cleared.design).toBeNull();

    // Wallet: adjustment 201, replay 200, mismatch 409; ledger + reconciliation.
    const adj = { userId: uid, amount: 1234, reason: 'Compensation for crash', idempotencyKey: 'e2e-adjust-0001' };
    await p('/wallet/adjustments', adj, 201);
    expect((await p('/wallet/adjustments', adj)).body.duplicate).toBe(true);
    await p('/wallet/adjustments', { ...adj, amount: 99 }, 409);
    expect((await g(`/wallet/users/${uid}/transactions?type=ADMIN_ADJUSTMENT`)).body.total).toBe(1);
    expect((await g('/wallet/reconciliation')).body.ok).toBe(true);
    await g('/wallet/ledger?limit=5');
    await g('/wallet/debts');
    await p('/rewards/grant', { userId: uid, amount: 500, reason: 'Event winner prize', idempotencyKey: 'e2e-grant-0001' }, 201);

    // Billing reads.
    await g('/billing/purchases');
    await g('/billing/refunds');
    await g('/billing/subscriptions?state=ACTIVE');
    expect((await g('/billing/products')).body.items.length).toBeGreaterThan(0);

    // Tournaments: presets, create, cancel (409 twice).
    expect((await g('/tournaments/presets')).body.structures).toHaveLength(3);
    const t = (await p('/tournaments', { name: 'Admin Cup', buyIn: 100, startingStack: 5000, structure: 'TURBO', startsAt: Date.now() + 3_600_000, minPlayers: 2, maxPlayers: 18 }, 201)).body;
    expect(t.createdByAdmin).toBe(true);
    // Announced to every active player: inbox entry that opens the tournament.
    expect(t.notified).toBeGreaterThan(0);
    const fan = (await http().post('/v1/auth/guest').send({}).expect(201)).body as AuthResponse;
    const t2 = (await p('/tournaments', { name: 'Fan Cup', buyIn: 0, startingStack: 5000, structure: 'TURBO', startsAt: Date.now() + 7_200_000, minPlayers: 2, maxPlayers: 18, announcement: 'Free Sunday cup, join us!' }, 201)).body;
    await new Promise((r) => setTimeout(r, 50));
    const inbox = (await http().get('/v1/notifications').set(bearer(fan.accessToken)).expect(200)).body as { items: { type: string; title: string; body: string; data: Record<string, string> }[] };
    expect(inbox.items.find((n) => n.data.tournamentId === t2.tournamentId)).toMatchObject({ type: 'TOURNAMENT_ANNOUNCED', title: 'New tournament: Fan Cup', body: 'Free Sunday cup, join us!' });
    const quiet = (await p('/tournaments', { name: 'Quiet Cup', buyIn: 0, startingStack: 5000, structure: 'TURBO', startsAt: Date.now() + 7_200_000, minPlayers: 2, maxPlayers: 18, notifyPlayers: false }, 201)).body;
    expect(quiet.notified).toBe(0);
    expect((await g(`/tournaments/${t.tournamentId}`)).body.blindLevels.length).toBeGreaterThan(0);
    expect((await p(`/tournaments/${t.tournamentId}/cancel`, { reason: 'Scheduling error' })).body.status).toBe('CANCELLED');
    await p(`/tournaments/${t.tournamentId}/cancel`, { reason: 'Scheduling error' }, 409);
    await g('/tournaments?status=REGISTRATION');

    // Clubs, rewards, events.
    await g('/clubs');
    await g('/clubs/nope', 404);
    await http().put('/v1/admin/rewards/daily').set(key).send({ ladder: [100, 200, 300], reason: 'Economy tuning' }).expect(200);
    expect((await g('/rewards/daily')).body.ladder).toEqual([100, 200, 300]);
    expect((await g('/rewards/missions')).body.daily.length).toBeGreaterThan(0);
    const ev = (await p('/events', { title: 'Admin XP', description: 'Double XP test', startsAt: Date.now(), endsAt: Date.now() + 86_400_000, effects: { xpMultiplier: 2 } }, 201)).body;
    expect(ev).toMatchObject({ state: 'ACTIVE', source: 'ADMIN' });
    expect((await p(`/events/${ev.id}/end`, { reason: 'Ended early' })).body.state).toBe('ENDED');

    // Content: news CRUD, banners (+ player view), broadcast rate limit.
    const news = (await p('/content/news', { title: 'Admin news', body: 'Hello', category: 'NEWS' }, 201)).body;
    await http().patch(`/v1/admin/content/news/${news.id}`).set(key).send({ pinned: true }).expect(200);
    await http().delete(`/v1/admin/content/news/${news.id}`).set(key).expect(204);
    const banner = (await p('/content/banners', { title: 'Weekend Cup', imageKey: 'banners/cup', deepLink: 'pokerverse://tournaments' }, 201)).body;
    const player = (await http().post('/v1/auth/guest').send({}).expect(201)).body as AuthResponse;
    expect((await http().get('/v1/banners').set(bearer(player.accessToken)).expect(200)).body.items.map((b: { bannerId: string }) => b.bannerId)).toContain(banner.bannerId);
    const sent = (await p('/content/broadcasts', { title: 'Hello all', body: 'Welcome!', reason: 'Launch note' }, 201)).body;
    expect(sent.recipients).toBeGreaterThan(0);
    expect((await p('/content/broadcasts', { title: 'Again', body: 'Too soon', reason: 'Spam' }, 429)).body.code).toBe('BROADCAST_RATE_LIMITED');

    // Moderation, support, analytics, settings.
    await g('/moderation/queue');
    await g('/moderation/chat-violations?channel=TABLE');
    await g('/support/tickets?status=OPEN');
    await g('/support/bugs');
    for (const a of ['retention', 'engagement', 'revenue', 'funnel', 'platforms']) await g(`/analytics/${a}`);
    expect((await g('/analytics/platforms')).body.signups.IOS.GUEST).toBeGreaterThanOrEqual(1);
    const s1 = (await http().patch('/v1/admin/settings').set(key).send({ reason: 'Force update', platforms: { android: { minSupportedVersion: '1.5.0', latestVersion: '1.6.0' } }, featureFlags: { clubs: false } }).expect(200)).body;
    expect(s1).toMatchObject({ source: 'RUNTIME', version: 1, featureFlags: expect.objectContaining({ clubs: false }) });
    expect((await http().get('/v1/app/config?platform=android&version=1.4.0').expect(200)).body).toMatchObject({ updateRequired: true, minSupportedVersion: '1.5.0' });
    await http().patch('/v1/admin/settings').set(key).send({ reason: 'Bad', platforms: { ios: { minSupportedVersion: 'abc' } } }).expect(400);
    expect((await p('/settings/rollback', { version: 0, reason: 'Back to env' })).body.source).toBe('ENV');
    expect((await g('/settings/history')).body.items).toHaveLength(2);
    expect((await g('/audit?action=SETTINGS_')).body.total).toBe(2);
  });
});
