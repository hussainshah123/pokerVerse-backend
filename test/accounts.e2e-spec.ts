import { Test } from '@nestjs/testing';
import { StandardSchemaValidationPipe, type INestApplication } from '@nestjs/common';
import { PasswordHasher } from '@nestjs/authentication';
import request from 'supertest';
import { io, type Socket } from 'socket.io-client';
import type { AddressInfo } from 'node:net';
import { AppModule } from '../src/app.module.js';
import type { AccountEvent } from '../src/contracts/accounts.contracts.js';
import type { AuthResponse } from '../src/contracts/game.contracts.js';
import { AppConfigService } from '../src/modules/app-config/app-config.service.js';
import { DevLogMailService } from '../src/modules/auth/mail.service.js';
import { PasswordResetCodesService } from '../src/modules/auth/password-reset.service.js';

process.env.JWT_SECRET ??= 'e2e-secret-e2e-secret-e2e-secret-e2e-secret';

describe('Accounts, social, clubs, support (e2e)', () => {
  let app: INestApplication;
  let url: string;
  let mail: DevLogMailService;
  const sockets: Socket[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PasswordHasher)
      .useValue(new PasswordHasher({ logN: 10 }))
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('v1', { exclude: ['health', 'health/ready'] });
    app.useGlobalPipes(new StandardSchemaValidationPipe());
    await app.listen(0);
    url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    mail = app.get(DevLogMailService);
  });

  afterAll(async () => {
    for (const s of sockets) s.close();
    await app.close();
  });

  const http = () => request(app.getHttpServer());
  const bearer = (a: AuthResponse) => ({ authorization: `Bearer ${a.accessToken}` });
  const guest = async (username?: string) => (await http().post('/v1/auth/guest').send(username ? { username } : {}).expect(201)).body as AuthResponse;
  const connect = async (a: AuthResponse) => {
    const s = io(`${url}/game`, { auth: { token: a.accessToken }, transports: ['websocket'] });
    sockets.push(s);
    await new Promise<void>((r) => s.on('connect', () => r()));
    // The gateway joins the user room after authenticating; give it a tick.
    await new Promise((r) => setTimeout(r, 50));
    return s;
  };
  const next = <T,>(s: Socket, type: string, pred: (p: T) => boolean = () => true) =>
    new Promise<T>((resolve) => {
      const h = (ev: AccountEvent<T>) => {
        if (pred(ev.payload)) {
          s.off(type, h);
          resolve(ev.payload);
        }
      };
      s.on(type, h);
    });

  it('profile: Player ID, first-run setup with age gate, countries, rename rules, avatars', async () => {
    const reg = (await http()
      .post('/v1/auth/register')
      .set('x-device-name', 'Pixel 8')
      .send({ email: 'pro@example.com', username: 'pro_file', password: 'correct horse' })
      .expect(201)).body as AuthResponse;
    expect((reg.user as unknown as { playerId: string }).playerId).toMatch(/^PV-[0-9A-Z]{6}$/);
    await http().post('/v1/auth/register').send({ email: 'adm@example.com', username: 'Admin', password: 'correct horse' }).expect(400);

    const me = (await http().get('/v1/profile/me').set(bearer(reg)).expect(200)).body;
    expect(me).toMatchObject({ username: 'pro_file', profileCompleted: false, emailVerified: false, country: null, hasPassword: true });

    const countries = (await http().get('/v1/profile/countries').expect(200)).body.countries as { code: string }[];
    expect(countries.length).toBe(249);

    const kid = await http().post('/v1/profile/setup').set(bearer(reg)).send({ avatar: 'fox', birthYear: new Date().getUTCFullYear() - 10 }).expect(400);
    expect(kid.body.code).toBe('AGE_RESTRICTED');
    await http().post('/v1/profile/setup').set(bearer(reg)).send({ avatar: 'fox', country: 'XX' }).expect(400);
    await http().post('/v1/profile/setup').set(bearer(reg)).send({ avatar: 'crown' }).expect(403); // VIP avatar
    const setup = await http().post('/v1/profile/setup').set(bearer(reg)).send({ username: 'River_King', avatar: 'fox', country: 'de', birthYear: 1990 }).expect(200);
    expect(setup.body).toMatchObject({ username: 'River_King', avatar: 'fox', country: 'DE', profileCompleted: true, birthYear: 1990 });
    expect(setup.body.usernameChangeAvailableAt).toBeGreaterThan(Date.now());

    const cooldown = await http().patch('/v1/profile').set(bearer(reg)).send({ username: 'Another_Name' }).expect(400);
    expect(cooldown.body.code).toBe('USERNAME_CHANGE_COOLDOWN');
    expect((await http().patch('/v1/profile').set(bearer(reg)).send({ country: null, avatar: 'ace' }).expect(200)).body).toMatchObject({ country: null, avatar: 'ace' });
    await http().patch('/v1/profile').set(bearer(reg)).send({}).expect(400);

    const avail = (u: string) => http().get('/v1/profile/username-available').query({ u }).set(bearer(reg)).expect(200);
    expect((await avail('river_king')).body).toMatchObject({ available: true }); // your own name
    expect((await avail('pokerverse_team')).body).toMatchObject({ available: false, reason: 'RESERVED' });
    expect((await avail('free_name_42')).body).toMatchObject({ available: true });
    const other = await guest();
    expect((await http().get('/v1/profile/username-available').query({ u: 'RIVER_KING' }).set(bearer(other)).expect(200)).body.reason).toBe('TAKEN');

    const avatars = (await http().get('/v1/profile/avatars').set(bearer(reg)).expect(200)).body;
    expect(avatars.avatars.find((a: { id: string }) => a.id === 'crown')).toMatchObject({ requires: 'VIP', unlocked: false });
  });

  it('email verification, guest linking, password reset and sessions', async () => {
    const g = await guest();
    await http().post('/v1/auth/email/send-code').set(bearer(g)).expect(400); // no email yet
    const linked = await http().post('/v1/auth/link-email').set(bearer(g)).send({ email: 'Linked@Example.com', password: 'long password' }).expect(200);
    expect(linked.body).toMatchObject({ id: g.user.id, isGuest: false, email: 'linked@example.com' });
    expect((await http().get('/v1/wallet').set(bearer(g)).expect(200)).body.balance).toBe(10_000);
    await http().post('/v1/auth/link-email').set(bearer(await guest())).send({ email: 'linked@example.com', password: 'long password' }).expect(409);

    const sent = await http().post('/v1/auth/email/send-code').set(bearer(g)).expect(202);
    expect(sent.body.sent).toBe(true);
    expect((await http().post('/v1/auth/email/send-code').set(bearer(g)).expect(429)).body.code).toBe('CODE_RESEND_COOLDOWN');
    const code = mail.lastCodeFor('linked@example.com', 'EMAIL_VERIFICATION')!;
    expect((await http().post('/v1/auth/email/verify').set(bearer(g)).send({ code }).expect(200)).body.emailVerified).toBe(true);

    // Two devices, then a reset signs both out.
    const phone = (await http().post('/v1/auth/login').set('x-device-name', 'Phone').send({ email: 'linked@example.com', password: 'long password' }).expect(200)).body as AuthResponse;
    const tablet = (await http().post('/v1/auth/login').set('x-device-name', 'Tablet').send({ email: 'linked@example.com', password: 'long password' }).expect(200)).body as AuthResponse;
    const list = (await http().get('/v1/auth/sessions').set(bearer(phone)).expect(200)).body.sessions as { id: string; deviceName: string; current: boolean }[];
    expect(list.find((s) => s.current)?.deviceName).toBe('Phone');
    const tabletSession = list.find((s) => s.deviceName === 'Tablet')!;
    await http().delete(`/v1/auth/sessions/${tabletSession.id}`).set(bearer(phone)).expect(204);
    await http().get('/v1/me').set(bearer(tablet)).expect(401); // access token dies with its session
    await http().post('/v1/auth/refresh').send({ refreshToken: tablet.refreshToken }).expect(401);

    const unknown = await http().post('/v1/auth/password/forgot').send({ email: 'nobody@example.com' }).expect(202);
    const known = await http().post('/v1/auth/password/forgot').send({ email: 'LINKED@example.com' }).expect(202);
    expect(unknown.body).toEqual(known.body);
    await app.get(PasswordResetCodesService).settled();
    const reset = mail.lastCodeFor('linked@example.com')!;
    const bad = await http().post('/v1/auth/password/reset').send({ email: 'linked@example.com', code: reset === '000000' ? '111111' : '000000', newPassword: 'brand new pass' }).expect(400);
    expect(bad.body.code).toBe('INVALID_RESET_CODE');
    await http().post('/v1/auth/password/reset').send({ email: 'linked@example.com', code: reset, newPassword: 'brand new pass' }).expect(204);
    await http().get('/v1/me').set(bearer(phone)).expect(401);
    await http().post('/v1/auth/password/reset').send({ email: 'linked@example.com', code: reset, newPassword: 'brand new pass' }).expect(400);
    const fresh = (await http().post('/v1/auth/login').send({ email: 'linked@example.com', password: 'brand new pass' }).expect(200)).body as AuthResponse;
    await http().post('/v1/auth/logout-all').set(bearer(fresh)).expect(204);
    await http().get('/v1/me').set(bearer(fresh)).expect(401);

    // 503 when GOOGLE_CLIENT_IDS is unset, 401 (bad token) when it is configured in .env.
    const google = await http().post('/v1/auth/oauth/google').send({ idToken: 'x.y.z' });
    expect(google.status === 503 ? google.body.code : google.status).toBe(google.status === 503 ? 'PROVIDER_NOT_CONFIGURED' : 401);
    await http().post('/v1/auth/oauth/apple').send({ identityToken: 'x.y.z' }).expect(503);
  });

  it('friends with live events, privacy, blocks, follows, public profiles, search and reports', async () => {
    const a = await guest('friend_alice');
    const b = await guest('friend_bob');
    const sb = await connect(b);
    const sa = await connect(a);

    const gotRequest = next<{ request: { requestId: string } }>(sb, 'friend:request');
    const sent = await http().post('/v1/social/friends/requests').set(bearer(a)).send({ target: (b.user as unknown as { playerId: string }).playerId }).expect(201);
    expect(sent.body.status).toBe('PENDING');
    const { request: req } = await gotRequest;
    const accepted = next<{ kind: string }>(sa, 'friend:update', (p) => p.kind === 'ACCEPTED');
    await http().post(`/v1/social/friends/requests/${req.requestId}/accept`).set(bearer(b)).expect(200);
    expect((await accepted).kind).toBe('ACCEPTED');
    const friends = (await http().get('/v1/social/friends').set(bearer(a)).expect(200)).body;
    expect(friends.friends).toEqual([expect.objectContaining({ userId: b.user.id, online: true })]);

    // Friend goes offline -> pushed.
    const offline = next<{ kind: string; userId: string }>(sa, 'friend:update', (p) => p.kind === 'OFFLINE');
    sb.close();
    expect((await offline).userId).toBe(b.user.id);

    const profile = (await http().get(`/v1/players/${b.user.id}`).set(bearer(a)).expect(200)).body;
    expect(profile.relationship).toMatchObject({ friend: true, canInvite: true });
    expect(profile.friendship).toMatchObject({ handsTogether: 0, lastPlayedTogether: null });
    expect(profile.stats).toMatchObject({ handsPlayed: 0, window: 'RECENT' });
    await http().get('/v1/players/PV-000000').set(bearer(a)).expect(404);
    expect((await http().get('/v1/players/search').query({ q: 'friend_' }).set(bearer(a)).expect(200)).body.players).toHaveLength(2);
    expect((await http().get('/v1/players/online').set(bearer(a)).expect(200)).body.onlineCount).toBeGreaterThanOrEqual(1); // lobby route intact
    expect((await http().get('/v1/players/recent').set(bearer(a)).expect(200)).body.players).toEqual([]);

    await http().put(`/v1/social/follows/${b.user.id}`).set(bearer(a)).expect(204);
    expect((await http().get('/v1/social/follows').set(bearer(b)).expect(200)).body.followersCount).toBe(1);

    // Privacy: B hides online status and refuses invites from everyone.
    expect((await http().patch('/v1/profile/privacy').set(bearer(b)).send({ showOnlineStatus: false, allowInvites: 'NOBODY' }).expect(200)).body).toMatchObject({
      showOnlineStatus: false,
      allowInvites: 'NOBODY',
      allowMessages: 'FRIENDS',
    });
    expect((await http().get(`/v1/players/${b.user.id}`).set(bearer(a)).expect(200)).body).toMatchObject({ online: null, relationship: { canInvite: false } });

    await http().put(`/v1/social/blocks/${a.user.id}`).set(bearer(b)).expect(204);
    expect((await http().get('/v1/social/friends').set(bearer(a)).expect(200)).body.friends).toEqual([]);
    expect((await http().post('/v1/social/friends/requests').set(bearer(a)).send({ target: b.user.id }).expect(403)).body.code).toBe('NOT_ALLOWED');
    expect((await http().post(`/v1/messages/${b.user.id}`).set(bearer(a)).send({ clientMessageId: 'm1', text: 'hi' }).expect(403)).body.code).toBe('BLOCKED');
    await http().get(`/v1/players/${b.user.id}`).set(bearer(a)).expect(404); // B blocked A
    await http().get(`/v1/players/${a.user.id}`).set(bearer(b)).expect(200);

    const report = await http().post('/v1/reports').set(bearer(a)).send({ targetUserId: b.user.id, reason: 'ABUSIVE_CHAT', details: 'rude' }).expect(201);
    expect(report.body.status).toBe('RECEIVED');
    await http().post('/v1/reports').set(bearer(a)).send({ targetUserId: b.user.id, reason: 'SPAM' }).expect(400);
  });

  it('direct messages: friends-only by default, live delivery, unread and read receipts', async () => {
    const a = await guest('dm_alice');
    const b = await guest('dm_bob');
    expect((await http().post(`/v1/messages/${b.user.id}`).set(bearer(a)).send({ clientMessageId: 'c0', text: 'hey' }).expect(403)).body.code).toBe('NOT_ALLOWED');
    const r = (await http().post('/v1/social/friends/requests').set(bearer(a)).send({ target: b.user.id }).expect(201)).body.request;
    await http().post(`/v1/social/friends/requests/${r.requestId}/accept`).set(bearer(b)).expect(200);

    const sb = await connect(b);
    const live = next<{ message: { text: string } }>(sb, 'dm:message');
    const m1 = (await http().post(`/v1/messages/${b.user.id}`).set(bearer(a)).send({ clientMessageId: 'c1', text: 'good game, shit river' }).expect(201)).body;
    expect(m1.text).toBe('good game, **** river');
    expect((await live).message.text).toBe('good game, **** river');
    expect((await http().post(`/v1/messages/${b.user.id}`).set(bearer(a)).send({ clientMessageId: 'c1', text: 'retry' }).expect(201)).body.messageId).toBe(m1.messageId);

    expect((await http().get('/v1/messages/unread').set(bearer(b)).expect(200)).body.unreadTotal).toBe(1);
    expect((await http().get('/v1/profile/me').set(bearer(b)).expect(200)).body.social.unreadMessages).toBe(1);
    const convos = (await http().get('/v1/messages/conversations').set(bearer(b)).expect(200)).body;
    expect(convos.conversations[0]).toMatchObject({ unread: 1, player: { userId: a.user.id } });
    const history = (await http().get(`/v1/messages/${a.user.id}`).set(bearer(b)).expect(200)).body;
    expect(history.messages).toHaveLength(1);
    expect((await http().post(`/v1/messages/${a.user.id}/read`).set(bearer(b)).send({ upTo: m1.seq }).expect(200)).body.unreadTotal).toBe(0);

    const typing = next<{ userId: string }>(sb, 'dm:typing');
    const sa = await connect(a);
    expect(await sa.emitWithAck('dm:typing', { toUserId: b.user.id })).toEqual({ ok: true });
    expect((await typing).userId).toBe(a.user.id);

    await http().post(`/v1/messages/${a.user.id}/${m1.messageId}/report`).set(bearer(b)).send({ reason: 'ABUSIVE_CHAT' }).expect(201);
    await http().delete(`/v1/messages/${b.user.id}/${m1.messageId}`).set(bearer(a)).expect(204);
  });

  it('clubs: create, join, roles, chat, members, stats and leaderboards', async () => {
    const owner = await guest('club_owner');
    const member = await guest('club_member');
    const created = await http().post('/v1/clubs').set(bearer(owner)).send({ name: 'Night Owls', tag: 'owl', icon: 'star', visibility: 'PRIVATE', requestId: 'k1' }).expect(201);
    expect(created.body).toMatchObject({ tag: 'OWL', myRole: 'OWNER', memberCount: 1 });
    const id = created.body.clubId as string;
    expect((await http().post('/v1/clubs').set(bearer(owner)).send({ name: 'Night Owls', tag: 'owl', icon: 'star', visibility: 'PRIVATE', requestId: 'k1' }).expect(201)).body.clubId).toBe(id);
    await http().post('/v1/clubs').set(bearer(member)).send({ name: 'night owls', tag: 'zz', icon: 'star', visibility: 'PUBLIC' }).expect(409);

    expect((await http().post(`/v1/clubs/${id}/join`).set(bearer(member)).expect(200)).body.status).toBe('PENDING');
    await http().get(`/v1/clubs/${id}/chat`).set(bearer(member)).expect(403);
    expect((await http().get(`/v1/clubs/${id}/requests`).set(bearer(owner)).expect(200)).body.requests).toHaveLength(1);
    await http().post(`/v1/clubs/${id}/requests/${member.user.id}/approve`).set(bearer(owner)).expect(200);
    await http().patch(`/v1/clubs/${id}/members/${owner.user.id}`).set(bearer(member)).send({ role: 'MEMBER' }).expect(403);
    await http().patch(`/v1/clubs/${id}/members/${member.user.id}`).set(bearer(owner)).send({ role: 'MODERATOR' }).expect(200);

    const so = await connect(owner);
    const live = next<{ message: { kind: string; text: string } }>(so, 'club:message', (p) => p.message.kind === 'TEXT');
    const msg = (await http().post(`/v1/clubs/${id}/chat`).set(bearer(member)).send({ clientMessageId: 'x1', text: 'hello owls' }).expect(201)).body;
    expect((await live).message.text).toBe('hello owls');
    await http().put(`/v1/clubs/${id}/chat/pinned`).set(bearer(member)).send({ messageId: msg.messageId }).expect(403); // MODERATOR can't pin
    expect((await http().put(`/v1/clubs/${id}/chat/pinned`).set(bearer(owner)).send({ messageId: msg.messageId }).expect(200)).body.pinned.messageId).toBe(msg.messageId);
    const chat = (await http().get(`/v1/clubs/${id}/chat`).set(bearer(owner)).expect(200)).body;
    expect(chat.messages.map((m: { kind: string; system: { event: string } | null }) => m.system?.event ?? m.kind)).toEqual(['JOINED', 'ROLE_CHANGED', 'TEXT']);
    expect(chat.pinned.messageId).toBe(msg.messageId);
    await http().post(`/v1/clubs/${id}/members/${owner.user.id}/mute`).set(bearer(member)).send({ minutes: 5 }).expect(403);

    const members = (await http().get(`/v1/clubs/${id}/members`).query({ sort: 'online' }).set(bearer(member)).expect(200)).body.members;
    expect(members[0]).toMatchObject({ userId: owner.user.id, role: 'OWNER', online: true });
    const stats = (await http().get(`/v1/clubs/${id}/stats`).set(bearer(member)).expect(200)).body;
    expect(stats).toMatchObject({ members: { total: 2, online: 1 }, level: { level: 1 } });
    expect(stats.trend).toHaveLength(7);
    expect((await http().get(`/v1/clubs/${id}/leaderboard`).set(bearer(member)).expect(200)).body.entries).toHaveLength(2);
    expect((await http().get('/v1/clubs/leaderboard').set(bearer(member)).expect(200)).body.entries[0].club.clubId).toBeDefined();
    expect((await http().get('/v1/clubs').query({ q: 'owl' }).set(bearer(member)).expect(200)).body.clubs).toHaveLength(1);
    expect((await http().get(`/v1/players/${member.user.id}`).set(bearer(owner)).expect(200)).body.club).toMatchObject({ clubId: id, role: 'MODERATOR' });

    await http().delete(`/v1/clubs/${id}`).set(bearer(member)).expect(403);
    await http().delete(`/v1/clubs/${id}`).set(bearer(owner)).expect(204);
    await http().get(`/v1/clubs/${id}`).set(bearer(owner)).expect(404);
  });

  it('notifications: devices, preferences and inbox fed by friend requests', async () => {
    const a = await guest('notif_alice');
    const b = await guest('notif_bob');
    await http().post('/v1/notifications/devices').set(bearer(b)).send({ token: 'fcm-token-'.padEnd(40, 'x'), platform: 'ios', appVersion: '1.0.0' }).expect(201);
    const prefs = (await http().patch('/v1/notifications/preferences').set(bearer(b)).send({ categories: { NEWS: false }, quietHours: { enabled: true } }).expect(200)).body;
    expect(prefs.categories).toMatchObject({ NEWS: false, FRIENDS: true, SYSTEM: true });
    expect(prefs.quietHours.enabled).toBe(true);
    await http().post('/v1/social/friends/requests').set(bearer(a)).send({ target: b.user.id }).expect(201);
    await new Promise((r) => setImmediate(r));
    const inbox = (await http().get('/v1/notifications').set(bearer(b)).expect(200)).body;
    expect(inbox.unreadCount).toBe(1);
    expect(inbox.items[0]).toMatchObject({ type: 'FRIEND_REQUEST', category: 'FRIENDS', data: { userId: a.user.id } });
    expect((await http().post('/v1/notifications/read').set(bearer(b)).send({ all: true }).expect(200)).body.unreadCount).toBe(0);
    await http().post('/v1/notifications/read').set(bearer(b)).send({}).expect(400);
    await http().delete(`/v1/notifications/devices/${'fcm-token-'.padEnd(40, 'x')}`).set(bearer(b)).expect(204);
  });

  it('settings: preferences sync with stale-write protection, account summary, export requests', async () => {
    const u = await guest('settings_user');
    const first = (await http().patch('/v1/profile/preferences').set(bearer(u)).send({ audio: { music: false }, updatedAt: 0 }).expect(200)).body;
    expect(first).toMatchObject({ audio: { music: false, sfx: true }, language: 'en' });
    await http().patch('/v1/profile/preferences').set(bearer(u)).send({ language: 'de', updatedAt: first.updatedAt }).expect(200);
    const stale = await http().patch('/v1/profile/preferences').set(bearer(u)).send({ language: 'fr', updatedAt: first.updatedAt - 1 }).expect(409);
    expect(stale.body).toMatchObject({ code: 'STALE_PREFERENCES', current: { language: 'de' } });
    await http().patch('/v1/profile/preferences').set(bearer(u)).send({ language: 'xx' }).expect(400);

    expect((await http().get('/v1/profile/account').set(bearer(u)).expect(200)).body).toMatchObject({ isGuest: true, linkedProviders: [], sessionsCount: 1, canDelete: true });
    await http().delete('/v1/auth/link/google').set(bearer(u)).expect(200);
    expect([401, 503]).toContain((await http().post('/v1/auth/link/google').set(bearer(u)).send({ idToken: 'a.b.c' })).status);

    const req = (await http().post('/v1/profile/export-requests').set(bearer(u)).expect(201)).body;
    expect(req.status).toBe('READY');
    const file = await http().get(req.downloadPath).set(bearer(u)).expect(200);
    expect(file.headers['content-disposition']).toContain('attachment');
    expect(file.body.profile.username).toBe('settings_user');
  });

  it('support: public FAQ, tickets and bug reports', async () => {
    const faq = (await http().get('/v1/support/faq').expect(200)).body.entries as { id: string; answer: string }[];
    expect(faq.length).toBeGreaterThanOrEqual(10);
    expect(faq.find((e) => e.id === 'chips-no-cash-value')?.answer).toContain('no cash value');
    const u = await guest();
    const t = await http().post('/v1/support/tickets').set(bearer(u)).send({ category: 'PURCHASES', subject: 'Missing chips', message: 'I bought chips but they did not arrive', requestId: 'r1' }).expect(201);
    expect(t.body).toMatchObject({ status: 'OPEN', messages: [{ from: 'PLAYER' }] });
    expect((await http().post('/v1/support/tickets').set(bearer(u)).send({ category: 'PURCHASES', subject: 'Missing chips', message: 'I bought chips but they did not arrive', requestId: 'r1' }).expect(201)).body.ticketId).toBe(t.body.ticketId);
    expect((await http().get('/v1/support/tickets').set(bearer(u)).expect(200)).body.tickets).toHaveLength(1);
    await http().get(`/v1/support/tickets/${t.body.ticketId}`).set(bearer(await guest())).expect(404);
    await http().post('/v1/support/bugs').set(bearer(u)).send({ appVersion: '1.0.0', device: 'Pixel 8', description: 'Cards overlap on small screens', logs: 'ok' }).expect(201);
    await http().post('/v1/support/bugs').set(bearer(u)).send({ appVersion: '1.0.0', device: 'Pixel 8', description: 'Cards overlap on small screens', logs: 'x'.repeat(10 * 1024 + 1) }).expect(400);
  });

  it('app config and maintenance mode', async () => {
    const cfg = (await http().get('/v1/app/config').query({ platform: 'android', version: '0.0.1' }).expect(200)).body;
    expect(cfg).toMatchObject({ platform: 'android', minSupportedVersion: '0.0.1', updateRequired: false, maintenance: { active: false } });
    await http().get('/v1/app/config').query({ platform: 'web' }).expect(400);

    const u = await guest();
    const appConfig = app.get(AppConfigService);
    appConfig.setMaintenance({ active: true, message: 'Back soon', until: null });
    try {
      const blocked = await http().get('/v1/lobby').set(bearer(u)).expect(503);
      expect(blocked.body).toMatchObject({ code: 'MAINTENANCE', message: 'Back soon' });
      await http().get('/health').expect(200);
      expect((await http().get('/v1/app/config').query({ platform: 'ios' }).expect(200)).body.maintenance.active).toBe(true);
      await http().post('/v1/auth/refresh').send({ refreshToken: u.refreshToken }).expect(200);
      await http().get('/v1/support/faq').expect(200);
      await http().get('/v1/me').expect(401); // still authentication first
    } finally {
      appConfig.setMaintenance(null);
    }
    await http().get('/v1/lobby').set(bearer(u)).expect(200);
  });

  it('exports data, then deletes the account (confirm phrase for guests, password for email accounts)', async () => {
    const g = await guest('to_be_deleted');
    await http().post('/v1/support/tickets').set(bearer(g)).send({ category: 'OTHER', subject: 'Hello', message: 'Just saying hello there' }).expect(201);
    const exp = (await http().get('/v1/profile/export').set(bearer(g)).expect(200)).body;
    expect(exp.profile.username).toBe('to_be_deleted');
    expect(exp.wallet.transactions[0]).toMatchObject({ type: 'WELCOME_BONUS', amount: 10_000 });
    expect(exp.supportTickets).toHaveLength(1);

    expect((await http().delete('/v1/profile').set(bearer(g)).send({}).expect(400)).body.code).toBe('CONFIRMATION_REQUIRED');
    await http().delete('/v1/profile').set(bearer(g)).send({ confirm: 'DELETE MY ACCOUNT' }).expect(204);
    await http().get('/v1/me').set(bearer(g)).expect(401);
    await http().post('/v1/auth/refresh').send({ refreshToken: g.refreshToken }).expect(401);
    expect((await http().get('/v1/profile/username-available').query({ u: 'to_be_deleted' }).set(bearer(await guest())).expect(200)).body.available).toBe(true);

    const e = (await http().post('/v1/auth/register').send({ email: 'del@example.com', username: 'del_me', password: 'correct horse' }).expect(201)).body as AuthResponse;
    expect((await http().delete('/v1/profile').set(bearer(e)).send({ password: 'wrong password' }).expect(403)).body.code).toBe('INVALID_PASSWORD');
    await http().delete('/v1/profile').set(bearer(e)).send({ password: 'correct horse' }).expect(204);
    await http().post('/v1/auth/login').send({ email: 'del@example.com', password: 'correct horse' }).expect(401);
    await http().post('/v1/auth/register').send({ email: 'del@example.com', username: 'del_me', password: 'correct horse' }).expect(201);
  });
});
