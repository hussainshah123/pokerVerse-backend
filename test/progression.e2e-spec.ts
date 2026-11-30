import { Test } from '@nestjs/testing';
import { StandardSchemaValidationPipe, type INestApplication } from '@nestjs/common';
import { PasswordHasher } from '@nestjs/authentication';
import request from 'supertest';
import { io, type Socket } from 'socket.io-client';
import type { AddressInfo } from 'node:net';
import { AppModule } from '../src/app.module.js';
import type { AuthResponse, GameEvent, GameTurnPayload, SnapshotPayload } from '../src/contracts/game.contracts.js';
import type { MissionsResponse, MissionView } from '../src/contracts/progression.contracts.js';
import { MissionsService } from '../src/modules/missions/missions.service.js';
import type { UserHandFacts } from '../src/modules/tables/hand-facts.js';
import { TablesService } from '../src/modules/tables/tables.service.js';
import { TournamentsService } from '../src/modules/tournaments/tournaments.service.js';

process.env.JWT_SECRET ??= 'e2e-secret-e2e-secret-e2e-secret-e2e-secret';
const ADMIN_KEY = 'e2e-admin-key-0123456789abcdef';

describe('Progression, economy, matchmaking and tournaments (e2e)', () => {
  let app: INestApplication;
  let url: string;
  const sockets: Socket[] = [];

  beforeAll(async () => {
    process.env.ADMIN_API_KEY = ADMIN_KEY;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PasswordHasher)
      .useValue(new PasswordHasher({ logN: 10 }))
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('v1', { exclude: ['health', 'health/ready', 'metrics'] });
    app.useGlobalPipes(new StandardSchemaValidationPipe());
    app.get(TablesService).timings = { turnMs: 3_000, startDelayMs: 50, nextHandDelayMs: 50, botMinMs: 5, botMaxMs: 10 };
    await app.listen(0);
    url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    for (const s of sockets) s.close();
    await app.close();
  });

  const http = () => request(app.getHttpServer());
  const guest = async () => (await http().post('/v1/auth/guest').send({}).expect(201)).body as AuthResponse;
  const bearer = (g: AuthResponse) => ({ authorization: `Bearer ${g.accessToken}` });
  const connect = async (g: AuthResponse) => {
    const s = io(`${url}/game`, { auth: { token: g.accessToken }, transports: ['websocket'] });
    sockets.push(s);
    await new Promise<void>((r) => s.on('connect', () => r()));
    return s;
  };
  const missionsOf = async (g: AuthResponse) => (await http().get('/v1/missions').set(bearer(g)).expect(200)).body as MissionsResponse;
  const all = (m: MissionsResponse): MissionView[] => [...m.daily, ...m.weekly];

  it('practice hand -> XP, mission progress and an idempotent mission claim; spectator never sees cards', async () => {
    // A player whose rotation has a "play N hands" mission (progress from any hand).
    let g!: AuthResponse;
    let playMission: MissionView | undefined;
    for (let i = 0; i < 10 && !playMission; i++) {
      g = await guest();
      playMission = all(await missionsOf(g)).find((m) => m.templateId === 'PLAY_HANDS' || m.templateId === 'PLAY_HANDS_W');
    }
    expect(playMission).toBeDefined();
    const before = (await http().get('/v1/progression/me').set(bearer(g)).expect(200)).body;
    expect(before).toMatchObject({ level: 1, xp: 0, stats: { handsPlayed: 0 } });

    const qp = (await http().post('/v1/tables/quick-play').set(bearer(g)).send({ kind: 'PRACTICE' }).expect(201)).body;
    expect(qp.reason).toMatch(/Practice/);
    const tableId = qp.tableId as string;
    const socket = await connect(g);
    let mySeat: number | null = null;
    let handId = '';
    const finished = new Promise<void>((resolve) => {
      socket.onAny((type: string, ev: GameEvent) => {
        if (type === 'table:snapshot') mySeat = (ev.payload as SnapshotPayload).mySeat;
        if (type === 'game:started') handId = ev.handId!;
        if (type === 'game:turn') {
          const t = ev.payload as GameTurnPayload;
          if (t.seat === mySeat) socket.emit('game:action', { tableId, handId, actionId: crypto.randomUUID(), action: t.legalActions.canCheck ? { type: 'CHECK' } : { type: 'CALL' } });
        }
        if (type === 'game:finished') resolve();
      });
    });
    expect((await socket.emitWithAck('table:join', { tableId, requestId: 'j1' })).ok).toBe(true);

    // A spectator watches the same table.
    const watcher = await guest();
    const ws = await connect(watcher);
    const watcherEvents: string[] = [];
    let watcherSnap: SnapshotPayload | null = null;
    ws.onAny((type: string, ev: GameEvent) => {
      watcherEvents.push(type);
      if (type === 'table:snapshot') watcherSnap = ev.payload as SnapshotPayload;
    });
    const spec = await ws.emitWithAck('table:spectate', { tableId });
    expect(spec).toEqual({ ok: true, data: { spectators: 1 } });
    expect((await ws.emitWithAck('chat:send', { tableId, messageId: 'm1', text: 'hi' })).error).toBe('NOT_SEATED');
    expect((await ws.emitWithAck('reaction:send', { tableId, code: 'GG' })).ok).toBe(true);
    expect((await ws.emitWithAck('reaction:send', { tableId, code: 'FIRE' })).error).toBe('EMOTE_PACK_REQUIRED');
    expect((await http().get(`/v1/tables/${tableId}`).set(bearer(g)).expect(200)).body.spectators).toBe(1);

    await finished;
    await new Promise((r) => setTimeout(r, 50));
    expect(watcherSnap!.myCards).toBeNull();
    expect(watcherSnap!.mySeat).toBeNull();
    expect(watcherEvents).toContain('game:finished');
    expect(watcherEvents).not.toContain('cards:private');

    const after = (await http().get('/v1/progression/me').set(bearer(g)).expect(200)).body;
    expect(after.xp).toBeGreaterThan(0);
    expect(after.stats.handsPlayed).toBeGreaterThanOrEqual(1);
    const progressed = all(await missionsOf(g)).find((m) => m.instanceId === playMission!.instanceId)!;
    expect(progressed.progress).toBeGreaterThanOrEqual(1);

    // Replay of the hand: own cards only.
    const hands = (await http().get('/v1/hands').set(bearer(g)).expect(200)).body;
    const replay = (await http().get(`/v1/hands/${hands[0].handId}/replay`).set(bearer(g)).expect(200)).body;
    expect(replay.players.find((p: { userId: string }) => p.userId === g.user.id).holeCards).toHaveLength(2);
    await http().get(`/v1/hands/${hands[0].handId}/replay`).set(bearer(watcher)).expect(403);

    // Finish the mission (server-side progress), then claim twice.
    const missions = app.get(MissionsService);
    const fact = { userId: g.user.id, finishedAt: Date.now(), kind: 'PRACTICE', won: false, sawFlop: false } as unknown as UserHandFacts;
    for (let i = 0; i < 100; i++) missions.onHand(fact);
    const balance = (await http().get('/v1/wallet').set(bearer(g))).body.balance as number;
    const claim = (await http().post(`/v1/missions/${encodeURIComponent(playMission!.instanceId)}/claim`).set(bearer(g)).expect(200)).body;
    expect(claim).toMatchObject({ duplicate: false, granted: { chips: playMission!.reward.chips } });
    expect(claim.wallet.balance).toBeGreaterThanOrEqual(balance + playMission!.reward.chips);
    expect((await http().post(`/v1/missions/${encodeURIComponent(playMission!.instanceId)}/claim`).set(bearer(g)).expect(200)).body.duplicate).toBe(true);

    // Level board lists the player; practice never counts for chips.
    const lv = (await http().get('/v1/leaderboards?board=LEVEL&period=ALL_TIME').set(bearer(g)).expect(200)).body;
    expect(lv.entries.some((e: { userId: string }) => e.userId === g.user.id)).toBe(true);
    const chips = (await http().get('/v1/leaderboards?board=CHIPS_WON&period=DAILY').set(bearer(g)).expect(200)).body;
    expect(chips.me).toBeNull();
    await http().get('/v1/leaderboards?board=NOPE').set(bearer(g)).expect(400);

    const leave = await socket.emitWithAck('table:leave', { tableId, requestId: 'l1' });
    expect(leave.ok).toBe(true);
    expect(leave.data).toHaveProperty('foldedCurrentHand');
  }, 40_000);

  it('private tables: PIN on join, invite link bypass, host-only start', async () => {
    const host = await guest();
    const friend = await guest();
    const stranger = await guest();
    await http().post('/v1/tables/private').set(bearer(host)).send({ name: 'Home Game', smallBlind: 10, maxSeats: 6, pin: '12' }).expect(400);
    const created = (await http().post('/v1/tables/private').set(bearer(host)).send({ name: 'Home Game', smallBlind: 10, maxSeats: 6, pin: '4321' }).expect(201)).body;
    expect(created).toMatchObject({ requiresPin: true, waitingForHost: true, hostUserId: host.user.id });
    expect(created.roomCode).toMatch(/^[A-Z2-9]{6}$/);
    const tableId = created.tableId;

    const hs = await connect(host);
    const ss = await connect(stranger);
    const fs = await connect(friend);
    expect((await hs.emitWithAck('table:join', { tableId, requestId: 'h' })).ok).toBe(true);
    expect((await ss.emitWithAck('table:join', { tableId, requestId: 's1' })).error).toBe('PIN_REQUIRED');
    expect((await ss.emitWithAck('table:join', { tableId, requestId: 's2', pin: '0000' })).error).toBe('WRONG_PIN');
    expect((await ss.emitWithAck('table:join', { tableId, requestId: 's3', pin: '4321' })).ok).toBe(true);

    const link = (await http().post(`/v1/tables/${tableId}/invite-link`).set(bearer(host)).expect(201)).body;
    expect(link.url).toBe(`pokerverse://join/${link.code}`);
    await http().post(`/v1/tables/${tableId}/invite-link`).set(bearer(friend)).expect(403);
    await http().get(`/v1/invite-links/${link.code}`).expect(401);
    const preview = (await http().get(`/v1/invite-links/${link.code}`).set(bearer(friend)).expect(200)).body;
    expect(preview.table).toMatchObject({ tableId, name: 'Home Game' });
    await http().get('/v1/invite-links/ZZZZZZ').set(bearer(friend)).expect(404);
    expect((await fs.emitWithAck('table:join', { tableId, requestId: 'f', inviteCode: link.code })).ok).toBe(true);

    expect((await ss.emitWithAck('room:start', { tableId })).error).toBe('HOST_ONLY');
    expect((await hs.emitWithAck('room:update', { tableId, turnSeconds: 30, pin: null })).ok).toBe(true);
    expect((await hs.emitWithAck('room:kick', { tableId, userId: stranger.user.id })).ok).toBe(true);
    expect((await ss.emitWithAck('table:join', { tableId, requestId: 's4' })).error).toBe('KICKED');
    expect((await hs.emitWithAck('room:start', { tableId })).ok).toBe(true);
    const details = (await http().get(`/v1/tables/${tableId}/details`).set(bearer(friend)).expect(200)).body;
    expect(details).toMatchObject({ requiresPin: false, joinBlockedReason: 'ALREADY_SEATED' });
    expect(details.players).toHaveLength(2);
  }, 20_000);

  it('Sit & Go registration charges and refunds the entry through the wallet', async () => {
    const g = await guest();
    const list = (await http().get('/v1/tournaments?type=SIT_AND_GO').set(bearer(g)).expect(200)).body.items;
    const sng = list.find((t: { buyIn: number; status: string }) => t.buyIn === 1_000 && t.status === 'REGISTRATION');
    expect(sng).toBeDefined();
    const before = (await http().get('/v1/wallet').set(bearer(g))).body.balance;
    const reg = (await http().post(`/v1/tournaments/${sng.tournamentId}/register`).set(bearer(g)).expect(200)).body;
    expect(reg).toMatchObject({ registeredByMe: true, registered: 1 });
    expect((await http().get('/v1/wallet').set(bearer(g))).body.balance).toBe(before - 1_000);
    await http().post(`/v1/tournaments/${sng.tournamentId}/register`).set(bearer(g)).expect(409);
    const mine = (await http().get('/v1/tournaments/me').set(bearer(g)).expect(200)).body.items;
    expect(mine.map((t: { tournamentId: string }) => t.tournamentId)).toContain(sng.tournamentId);
    expect((await http().get(`/v1/tournaments/${sng.tournamentId}/players`).set(bearer(g)).expect(200)).body.items).toHaveLength(1);
    await http().post(`/v1/tournaments/${sng.tournamentId}/unregister`).set(bearer(g)).expect(200);
    expect((await http().get('/v1/wallet').set(bearer(g))).body.balance).toBe(before);
    await http().get('/v1/tournaments/not-a-uuid').set(bearer(g)).expect(400);
    expect(app.get(TournamentsService).list(g.user.id, { type: 'SCHEDULED' }).length).toBeGreaterThan(0);
  });

  it('economy, lobby, cosmetics, events and ops endpoints', async () => {
    const g = await guest();
    const daily = (await http().post('/v1/rewards/daily/claim').set(bearer(g)).expect(200)).body;
    expect(daily).toMatchObject({ amount: 1_000, streakDay: 1, nextAmount: 1_500 });
    expect(daily.ladder).toHaveLength(7);
    const lobby = (await http().get('/v1/lobby').set(bearer(g)).expect(200)).body;
    expect(lobby.canAffordCheapestTable).toBe(true);
    expect(lobby.dailyReward).toMatchObject({ available: false, streakDay: 2 });
    const home = (await http().get('/v1/lobby/home').set(bearer(g)).expect(200)).body;
    expect(home.stakeTiers).toHaveLength(4);
    expect(home.news.length).toBeGreaterThan(0);
    expect((await http().get('/v1/wallet/affordability').set(bearer(g)).expect(200)).body).toMatchObject({ canAffordCheapestTable: true, shortfall: 0 });
    expect((await http().get('/v1/wallet/summary').set(bearer(g)).expect(200)).body.lifetimeRewardChips).toBeGreaterThan(0);
    expect((await http().get('/v1/wallet/transactions?type=REWARD').set(bearer(g)).expect(200)).body.items.length).toBeGreaterThan(0);
    expect((await http().get('/v1/tables?stakes=micro&seats=9').set(bearer(g)).expect(200)).body.every((t: { stakes: string }) => t.stakes === 'micro')).toBe(true);
    const qp = (await http().post('/v1/tables/quick-play').set(bearer(g)).send({ kind: 'CASH', stakes: 'low', seats: 6 }).expect(201)).body;
    expect(qp.reason.length).toBeGreaterThan(0);

    const cos = (await http().get('/v1/cosmetics?category=CHIP_SKIN').set(bearer(g)).expect(200)).body;
    expect(cos.items).toHaveLength(8);
    await http().post('/v1/cosmetics/equip').set(bearer(g)).send({ itemId: 'frame_gold' }).expect(403);
    expect((await http().post('/v1/cosmetics/equip').set(bearer(g)).send({ itemId: 'cardback_classic' }).expect(200)).body.equipped.CARD_BACK).toBe('cardback_classic');
    expect((await http().get('/v1/events/active').set(bearer(g)).expect(200)).body).toHaveProperty('upcoming');
    expect((await http().get('/v1/season').set(bearer(g)).expect(200)).body.tiers).toHaveLength(30);
    expect((await http().get('/v1/progression/levels').set(bearer(g)).expect(200)).body.next).toHaveLength(10);
    expect((await http().get('/v1/progression/achievements/FIRST_HAND').set(bearer(g)).expect(200)).body.next.id).toBe('HANDS_100');
    expect((await http().get(`/v1/players/${g.user.id}/stats`).set(bearer(g)).expect(200)).body.handsPlayed).toBe(0);
    await http().post('/v1/progression/achievements/FIRST_HAND/claim').set(bearer(g)).expect(400);
    expect((await http().get('/v1/ads/status').set(bearer(g)).expect(200)).body).toHaveProperty('remainingToday');

    await http().post('/v1/analytics/events').set(bearer(g)).send({ events: [{ name: 'lobby_view', props: { email: 'x@y.z', tab: 'home' } }] }).expect(202);
    await http().post('/v1/analytics/events').set(bearer(g)).send({ events: [{ name: 'made_up' }] }).expect(400);
    await http().get('/v1/admin/analytics/summary').expect(401);
    const summary = (await http().get('/v1/admin/analytics/summary?days=1').set('x-admin-key', ADMIN_KEY).expect(200)).body;
    expect(summary.days[0].events.lobby_view.count).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(summary)).not.toContain('x@y.z');
    expect((await http().get('/v1/admin/fraud/cases').set('x-admin-key', ADMIN_KEY).expect(200)).body).toHaveProperty('items');

    const metrics = await http().get('/metrics').expect(200);
    expect(metrics.headers['content-type']).toContain('text/plain');
    expect(metrics.text).toContain('pokerverse_wallet_reconciliation_mismatches 0');
    expect(metrics.text).toMatch(/pokerverse_tables\{kind="CASH"\} \d+/);
  });
});
