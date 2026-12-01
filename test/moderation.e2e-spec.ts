import { Test } from '@nestjs/testing';
import { StandardSchemaValidationPipe, type INestApplication } from '@nestjs/common';
import { PasswordHasher } from '@nestjs/authentication';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import type { AuthResponse } from '../src/contracts/game.contracts.js';
import type { AccountSuspendedError, QueueItemView } from '../src/contracts/moderation.contracts.js';
import { ProfileService } from '../src/modules/profile/profile.service.js';
import { SuspensionsService } from '../src/modules/users/suspensions.service.js';

process.env.JWT_SECRET ??= 'e2e-secret-e2e-secret-e2e-secret-e2e-secret';
const ADMIN_KEY = 'e2e-admin-key-0123456789abcdef';
process.env.ADMIN_API_KEY = ADMIN_KEY;

describe('Support & safety: moderation, suspensions, appeals, deletion (e2e)', () => {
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
  const admin = { 'x-admin-key': ADMIN_KEY, 'x-moderator': 'alice' };
  const bearer = (a: AuthResponse) => ({ authorization: `Bearer ${a.accessToken}` });
  const register = async (email: string, username: string) =>
    (await http().post('/v1/auth/register').send({ email, username, password: 'correct horse' }).expect(201)).body as AuthResponse;
  const guest = async () => (await http().post('/v1/auth/guest').send({}).expect(201)).body as AuthResponse;

  it('admin API needs the key', async () => {
    await http().get('/v1/admin/moderation/queue').expect(401);
    await http().get('/v1/admin/moderation/queue').set({ 'x-admin-key': 'wrong-key-wrong-key-xx' }).expect(401);
  });

  it('report → queue → suspend → sign-in blocked → appeal → overturn → sign-in works', async () => {
    const cheater = await register('cheat@example.com', 'cheat_er');
    const r1 = await guest();
    const r2 = await guest();
    for (const r of [r1, r2]) {
      await http().post('/v1/reports').set(bearer(r)).send({ targetUserId: cheater.user.id, reason: 'CHEATING', details: 'always knows my cards' }).expect(201);
    }
    const mine = await http().get('/v1/reports/mine').set(bearer(r1)).expect(200);
    expect(mine.body.reports[0]).toMatchObject({ targetUsername: 'cheat_er', status: 'UNDER_REVIEW' });

    const queue = (await http().get('/v1/admin/moderation/queue').set(admin).expect(200)).body.items as QueueItemView[];
    const item = queue.find((q) => q.targetUserId === cheater.user.id)!;
    expect(item).toMatchObject({ openReports: 2, distinctReporters: 2, currentlySuspended: false });

    // SUSPEND needs a reason and duration.
    await http().post(`/v1/admin/moderation/users/${cheater.user.id}/resolve`).set(admin).send({ action: 'SUSPEND', category: 'CHEATING' }).expect(400);
    const res = await http()
      .post(`/v1/admin/moderation/users/${cheater.user.id}/resolve`)
      .set(admin)
      .send({ action: 'SUSPEND', category: 'CHEATING', reason: 'Multiple reports of using outside help.', durationHours: 72, note: 'clear pattern' })
      .expect(200);
    expect(res.body).toMatchObject({ action: 'SUSPEND', reportsResolved: 2, suspension: { permanent: false, canAppeal: true } });

    // Existing token stops working at once; the reporter sees the outcome.
    await http().get('/v1/me').set(bearer(cheater)).expect(401);
    expect((await http().get('/v1/reports/mine').set(bearer(r1)).expect(200)).body.reports[0].status).toBe('ACTION_TAKEN');

    // Wrong password: generic 401 (no leak). Right password: 403 with the notice and an appeal token.
    await http().post('/v1/auth/login').send({ email: 'cheat@example.com', password: 'nope' }).expect(401);
    const blocked = await http().post('/v1/auth/login').send({ email: 'cheat@example.com', password: 'correct horse' }).expect(403);
    const body = blocked.body as AccountSuspendedError;
    expect(body.code).toBe('ACCOUNT_SUSPENDED');
    expect(body.suspension.reason).toContain('outside help');
    expect(body.appealToken.length).toBeGreaterThan(20);

    // Appeal: too short → 400; ok → PENDING; second → 409.
    await http().post('/v1/moderation/appeals').send({ appealToken: body.appealToken, message: 'short' }).expect(400);
    const appealed = await http()
      .post('/v1/moderation/appeals')
      .send({ appealToken: body.appealToken, message: 'I was playing on my own, please review my hands again.' })
      .expect(201);
    expect(appealed.body.appeal.status).toBe('PENDING');
    expect(appealed.body.canAppeal).toBe(false);
    await http().post('/v1/moderation/appeals').send({ appealToken: body.appealToken, message: 'Another appeal for the same suspension.' }).expect(409);
    await http().get('/v1/moderation/appeals/status').query({ appealToken: 'x'.repeat(30) }).expect(401);

    const appeals = (await http().get('/v1/admin/moderation/appeals?status=PENDING').set(admin).expect(200)).body.appeals;
    const appealId = appeals.find((a: { userId: string }) => a.userId === cheater.user.id).appealId;
    const decided = await http().post(`/v1/admin/moderation/appeals/${appealId}/decide`).set(admin).send({ decision: 'OVERTURN', response: 'After review we found no evidence.' }).expect(200);
    expect(decided.body.appeal).toMatchObject({ status: 'OVERTURNED', response: 'After review we found no evidence.' });
    const status = await http().get('/v1/moderation/appeals/status').query({ appealToken: body.appealToken }).expect(200);
    expect(status.body.appeal.status).toBe('OVERTURNED');

    await http().post('/v1/auth/login').send({ email: 'cheat@example.com', password: 'correct horse' }).expect(200);
    const audit = (await http().get('/v1/admin/moderation/audit').set(admin).expect(200)).body.entries;
    expect(audit.map((a: { action: string }) => a.action)).toEqual(expect.arrayContaining(['REPORTS_SUSPEND', 'APPEAL_FILED', 'APPEAL_OVERTURNED']));
    expect(audit.find((a: { action: string }) => a.action === 'REPORTS_SUSPEND').actor).toBe('mod:alice');
  });

  it('temporary suspensions lift themselves; bans are permanent; dismiss closes reports', async () => {
    const a = await register('temp@example.com', 'temp_player');
    const r = await guest();
    await http().post('/v1/reports').set(bearer(r)).send({ targetUserId: a.user.id, reason: 'ABUSIVE_CHAT' }).expect(201);
    await http()
      .post(`/v1/admin/moderation/users/${a.user.id}/resolve`)
      .set(admin)
      .send({ action: 'SUSPEND', category: 'ABUSIVE_CHAT', reason: 'Abusive chat at the table.', durationHours: 1 })
      .expect(200);
    await http().post('/v1/auth/login').send({ email: 'temp@example.com', password: 'correct horse' }).expect(403);
    const sus = app.get(SuspensionsService);
    const realNow = sus.now;
    sus.now = () => realNow() + 2 * 3_600_000;
    await http().post('/v1/auth/login').send({ email: 'temp@example.com', password: 'correct horse' }).expect(200);
    sus.now = realNow;

    const b = await register('ban@example.com', 'ban_player');
    await http().post(`/v1/admin/moderation/users/${b.user.id}/resolve`).set(admin).send({ action: 'BAN', category: 'FRAUD', reason: 'Chip dumping across accounts.' }).expect(200);
    const banned = await http().post('/v1/auth/login').send({ email: 'ban@example.com', password: 'correct horse' }).expect(403);
    expect(banned.body.suspension).toMatchObject({ permanent: true, until: null });

    const c = await register('fine@example.com', 'fine_player');
    await http().post('/v1/reports').set(bearer(r)).send({ targetUserId: c.user.id, reason: 'OTHER' }).expect(201);
    await http().post(`/v1/admin/moderation/users/${c.user.id}/resolve`).set(admin).send({ action: 'DISMISS', category: 'OTHER' }).expect(200);
    expect((await http().get('/v1/reports/mine').set(bearer(r)).expect(200)).body.reports.find((x: { targetUsername: string }) => x.targetUsername === 'fine_player').status).toBe('NO_ACTION');
    await http().get('/v1/me').set(bearer(c)).expect(200);
  });

  it('account deletion: schedule with grace period, cancel, then run when due', async () => {
    const a = await register('leaving@example.com', 'leaving_now');
    await http().post('/v1/profile/deletion').set(bearer(a)).send({ password: 'wrong password' }).expect(403);
    const s = await http().post('/v1/profile/deletion').set(bearer(a)).send({ password: 'correct horse' }).expect(201);
    expect(s.body.deleteAt - s.body.scheduledAt).toBe(7 * 24 * 3_600_000);
    await http().post('/v1/profile/deletion').set(bearer(a)).send({ password: 'correct horse' }).expect(409);
    expect((await http().get('/v1/profile/account').set(bearer(a)).expect(200)).body.pendingDeletion).toMatchObject({ deleteAt: s.body.deleteAt });
    await http().delete('/v1/profile/deletion').set(bearer(a)).expect(204);
    await http().delete('/v1/profile/deletion').set(bearer(a)).expect(404);

    await http().post('/v1/profile/deletion').set(bearer(a)).send({ password: 'correct horse' }).expect(201);
    const profile = app.get(ProfileService);
    expect(await profile.runDueDeletions()).toBe(0);
    const realNow = profile.now;
    profile.now = () => realNow() + 8 * 24 * 3_600_000;
    expect(await profile.runDueDeletions()).toBe(1);
    profile.now = realNow;
    await http().get('/v1/me').set(bearer(a)).expect(401);
    await http().post('/v1/auth/login').send({ email: 'leaving@example.com', password: 'correct horse' }).expect(401);
  });
});
