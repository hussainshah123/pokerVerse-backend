import { Test } from '@nestjs/testing';
import { StandardSchemaValidationPipe, type INestApplication } from '@nestjs/common';
import { PasswordHasher } from '@nestjs/authentication';
import request from 'supertest';
import { io, type Socket } from 'socket.io-client';
import type { AddressInfo } from 'node:net';
import { AppModule } from '../src/app.module.js';
import type {
  AuthResponse,
  GameEvent,
  GameTurnPayload,
  InviteReceivedPayload,
  InviteResultPayload,
  LobbyUpdatePayload,
  SnapshotPayload,
} from '../src/contracts/game.contracts.js';
import { TablesService } from '../src/modules/tables/tables.service.js';

process.env.JWT_SECRET ??= 'e2e-secret-e2e-secret-e2e-secret-e2e-secret';

describe('PokerVerse API (e2e)', () => {
  let app: INestApplication;
  let url: string;
  const sockets: Socket[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PasswordHasher)
      .useValue(new PasswordHasher({ logN: 10 }))
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('v1', { exclude: ['health', 'health/ready'] });
    app.useGlobalPipes(new StandardSchemaValidationPipe());
    const tables = app.get(TablesService);
    tables.timings = { turnMs: 3_000, startDelayMs: 50, nextHandDelayMs: 50, botMinMs: 5, botMaxMs: 10 };
    await app.listen(0);
    url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    for (const s of sockets) s.close();
    await app.close();
  });

  const http = () => request(app.getHttpServer());

  it('requires a token for private routes', async () => {
    await http().get('/v1/me').expect(401);
    await http().get('/health').expect(200);
  });

  it('registers, signs in without leaking which emails exist, and rotates refresh tokens', async () => {
    const reg = await http()
      .post('/v1/auth/register')
      .send({ email: 'ana@example.com', username: 'ana_01', password: 'correct horse' })
      .expect(201);
    expect(reg.body.user.wallet.balance).toBe(10_000);
    await http().post('/v1/auth/register').send({ email: 'ana@example.com', username: 'ana_02', password: 'correct horse' }).expect(409);
    await http().post('/v1/auth/register').send({ email: 'x', username: 'a', password: '1', admin: true }).expect(400);

    const wrong = await http().post('/v1/auth/login').send({ email: 'ana@example.com', password: 'nope' }).expect(401);
    const unknown = await http().post('/v1/auth/login').send({ email: 'nobody@example.com', password: 'nope' }).expect(401);
    expect(wrong.body.message).toBe(unknown.body.message);

    const login = await http().post('/v1/auth/login').send({ email: 'ana@example.com', password: 'correct horse' }).expect(200);
    const me = await http().get('/v1/me').set('authorization', `Bearer ${login.body.accessToken}`).expect(200);
    expect(me.body).toMatchObject({ username: 'ana_01', isGuest: false });

    const r1 = await http().post('/v1/auth/refresh').send({ refreshToken: login.body.refreshToken }).expect(200);
    expect(r1.body.refreshToken).not.toBe(login.body.refreshToken);
    await http().post('/v1/auth/refresh').send({ refreshToken: login.body.refreshToken }).expect(401);
  });

  it('plays a full practice hand over Socket.IO', async () => {
    const guest = (await http().post('/v1/auth/guest').send({}).expect(201)).body as AuthResponse;
    const auth = { authorization: `Bearer ${guest.accessToken}` };
    const lobby = await http().get('/v1/lobby').set(auth).expect(200);
    expect(lobby.body.tables.length).toBeGreaterThan(0);
    const { tableId } = (await http().post('/v1/tables/quick-play').set(auth).send({ kind: 'PRACTICE' }).expect(201)).body;

    const socket = io(`${url}/game`, { auth: { token: guest.accessToken }, transports: ['websocket'] });
    sockets.push(socket);
    let mySeat: number | null = null;
    let handId = '';
    const privateCards: string[][] = [];
    const finished = new Promise<GameEvent>((resolve) => {
      socket.onAny((type: string, ev: GameEvent) => {
        if (type === 'table:snapshot') mySeat = (ev.payload as SnapshotPayload).mySeat;
        if (type === 'game:started') handId = ev.handId!;
        if (type === 'cards:private') privateCards.push((ev.payload as { cards: string[] }).cards);
        if (type === 'game:turn') {
          const t = ev.payload as GameTurnPayload;
          if (t.seat === mySeat) {
            const action = t.legalActions.canCheck ? { type: 'CHECK' } : { type: 'CALL' };
            socket.emit('game:action', { tableId, handId, actionId: crypto.randomUUID(), action });
          }
        }
        if (type === 'game:finished') resolve(ev);
      });
    });
    await new Promise<void>((r) => socket.on('connect', () => r()));
    const ack = await socket.emitWithAck('table:join', { tableId, requestId: 'join-1' });
    expect(ack).toEqual({ ok: true, data: { seat: 0 } });

    const ev = await finished;
    const result = (ev.payload as { result: { deltas: { delta: number }[] } }).result;
    expect(result.deltas.reduce((s, d) => s + d.delta, 0)).toBe(0);
    expect(privateCards[0]).toHaveLength(2);

    const bad = await socket.emitWithAck('game:action', { tableId, handId, actionId: 'a', action: { type: 'RAISE', amount: -1 } });
    expect(bad.ok).toBe(false);
    // Practice chips never touch the wallet.
    const wallet = await http().get('/v1/wallet').set(auth).expect(200);
    expect(wallet.body.balance).toBe(10_000);
    expect(await socket.emitWithAck('table:leave', { tableId, requestId: 'leave-1' })).toMatchObject({ ok: true });
  }, 30_000);

  it('live lobby + play invites between two players', async () => {
    const a = (await http().post('/v1/auth/guest').send({ username: 'host_player' }).expect(201)).body as AuthResponse;
    const b = (await http().post('/v1/auth/guest').send({ username: 'guest_player' }).expect(201)).body as AuthResponse;
    const connect = async (token: string) => {
      const s = io(`${url}/game`, { auth: { token }, transports: ['websocket'] });
      sockets.push(s);
      await new Promise<void>((r) => s.on('connect', () => r()));
      return s;
    };
    const next = <T,>(s: Socket, type: string, pred: (p: T) => boolean = () => true) =>
      new Promise<T>((resolve) => {
        const h = (ev: GameEvent<T>) => {
          if (pred(ev.payload)) {
            s.off(type, h);
            resolve(ev.payload);
          }
        };
        s.on(type, h);
      });

    const sa = await connect(a.accessToken);
    const firstLobby = next<LobbyUpdatePayload>(sa, 'lobby:update');
    expect(await sa.emitWithAck('lobby:subscribe', {})).toEqual({ ok: true });
    expect((await firstLobby).tables.length).toBeGreaterThan(0);

    // B coming online is pushed to A's lobby.
    const seesB = next<LobbyUpdatePayload>(sa, 'lobby:update', (p) => p.players.some((x) => x.userId === b.user.id));
    const sb = await connect(b.accessToken);
    const online = await seesB;
    expect(online.players.find((x) => x.userId === b.user.id)).toMatchObject({ username: 'guest_player', status: 'LOBBY' });

    // Invites validate the target.
    expect((await sa.emitWithAck('invite:send', { toUserId: a.user.id, requestId: 'r0' })).error).toBe('CANNOT_INVITE_SELF');
    expect((await sa.emitWithAck('invite:send', { toUserId: 'nobody', requestId: 'r00' })).error).toBe('PLAYER_OFFLINE');

    // A invites B; B receives it with table details, accepts; both are told the table.
    const received = next<InviteReceivedPayload>(sb, 'invite:received');
    const sent = await sa.emitWithAck('invite:send', { toUserId: b.user.id, requestId: 'r1' });
    expect(sent.ok).toBe(true);
    const { invite } = await received;
    expect(invite.from.username).toBe('host_player');
    expect(invite.table.kind).toBe('PRIVATE');
    const resultA = next<InviteResultPayload>(sa, 'invite:result');
    const resp = await sb.emitWithAck('invite:respond', { inviteId: invite.inviteId, accept: true });
    expect(resp).toEqual({ ok: true, data: { tableId: invite.table.tableId } });
    expect(await resultA).toMatchObject({ status: 'ACCEPTED', tableId: invite.table.tableId });

    // Both sit down; the lobby shows the table populated and both as PLAYING.
    const seated = next<LobbyUpdatePayload>(sa, 'lobby:update', (p) =>
      p.players.filter((x) => x.status === 'PLAYING' && x.tableId === invite.table.tableId).length === 2,
    );
    expect((await sa.emitWithAck('table:join', { tableId: invite.table.tableId, requestId: 'j1' })).ok).toBe(true);
    expect((await sb.emitWithAck('table:join', { tableId: invite.table.tableId, requestId: 'j2' })).ok).toBe(true);
    await seated;

    // A declined invite reaches the sender.
    const c = (await http().post('/v1/auth/guest').send({}).expect(201)).body as AuthResponse;
    const sc = await connect(c.accessToken);
    const gotC = next<InviteReceivedPayload>(sc, 'invite:received');
    await sa.emitWithAck('invite:send', { toUserId: c.user.id, requestId: 'r2' });
    const inv2 = (await gotC).invite;
    expect(inv2.table.tableId).toBe(invite.table.tableId); // A's current table has free seats
    const declined = next<InviteResultPayload>(sa, 'invite:result', (p) => p.inviteId === inv2.inviteId);
    await sc.emitWithAck('invite:respond', { inviteId: inv2.inviteId, accept: false });
    expect((await declined).status).toBe('DECLINED');

    const rest = await http().get('/v1/players/online').set({ authorization: `Bearer ${a.accessToken}` }).expect(200);
    expect(rest.body.onlineCount).toBeGreaterThanOrEqual(3);
  }, 30_000);

  it('rejects sockets without a valid token', async () => {
    const socket = io(`${url}/game`, { auth: { token: 'garbage' }, transports: ['websocket'] });
    sockets.push(socket);
    await new Promise<void>((resolve) => socket.on('disconnect', () => resolve()));
  });
});
