import { Logger, Optional } from '@nestjs/common';
import { chatViolations } from '../../common/chat-violations.js';
import { isMaintenanceActive } from '../app-config/app-config.service.js';
import { PrivacyService } from '../social/privacy.service.js';
import { WsAuthenticator } from '@nestjs/authentication';
import {
  ConnectedSocket,
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  type OnGatewayConnection,
  type OnGatewayDisconnect,
  type OnGatewayInit,
} from '@nestjs/websockets';
import type { Namespace, Socket } from 'socket.io';
import { merge, throttleTime } from 'rxjs';
import { z } from 'zod';
import {
  ClientEvents,
  REACTION_CODES,
  ServerEvents,
  type Ack,
  type GameEvent,
  type ServerEventName,
} from '../../contracts/game.contracts.js';
import type { User } from '../users/users.repository.js';
import { UserNotifier } from '../realtime/user-notifier.service.js';
import { WalletService } from '../wallet/wallet.service.js';
import { TableError } from './table.js';
import { TablesService } from './tables.service.js';
import { moderateChat, ChatRateLimiter } from './chat-moderation.js';
import { InvitesService, inviteErrorCode } from './invites.service.js';
import { PresenceService } from './presence.service.js';
import { SOCKET_BURST, SOCKET_RATE_PER_SECOND, TokenBucket } from './socket-rate-limit.js';
import { ExtraClientEvents } from '../../contracts/progression.contracts.js';

const id = z.string().min(1).max(64);
const pin = z.string().regex(/^\d{4,8}$/);
const inviteCode = z.string().regex(/^[A-Za-z0-9]{6}$/);
const joinSchema = z.strictObject({
  tableId: id,
  requestId: id,
  buyIn: z.number().int().positive().optional(),
  seat: z.number().int().min(0).max(8).optional(),
  pin: pin.optional(),
  inviteCode: inviteCode.optional(),
});
const spectateSchema = z.strictObject({ tableId: id, pin: pin.optional(), inviteCode: inviteCode.optional() });
const unspectateSchema = z.strictObject({ tableId: id });
const tableOnly = z.strictObject({ tableId: id });
const sitOutSchema = z.strictObject({ tableId: id, nextHand: z.boolean() });
const settingsSchema = z.strictObject({ tableId: id, autoRebuy: z.boolean(), autoTopUpTo: z.number().int().positive().optional() });
const addChipsSchema = z.strictObject({ tableId: id, amount: z.number().int().positive().max(10_000_000) });
const roomUpdateSchema = z.strictObject({
  tableId: id,
  smallBlind: z.number().int().min(5).max(10_000).optional(),
  maxSeats: z.union([z.literal(2), z.literal(6), z.literal(9)]).optional(),
  pin: pin.nullable().optional(),
  turnSeconds: z.number().int().min(10).max(60).optional(),
});
const roomKickSchema = z.strictObject({ tableId: id, userId: id });
const roomReadySchema = z.strictObject({ tableId: id, ready: z.boolean() });
const leaveSchema = z.strictObject({ tableId: id, requestId: id });
const actionSchema = z.strictObject({
  tableId: id,
  handId: id,
  actionId: id,
  expectedVersion: z.number().int().nonnegative().optional(),
  action: z.strictObject({
    type: z.enum(['FOLD', 'CHECK', 'CALL', 'BET', 'RAISE', 'ALL_IN']),
    amount: z.number().int().positive().optional(),
  }),
});
const reconnectSchema = z.strictObject({ tableId: id, lastSeenSequence: z.number().int().nonnegative() });
const chatSchema = z.strictObject({ tableId: id, messageId: id, text: z.string().trim().min(1).max(200) });
const reactionSchema = z.strictObject({ tableId: id, code: z.enum(REACTION_CODES) });
const inviteSendSchema = z.strictObject({ toUserId: id, requestId: id, tableId: id.optional() });
const inviteRespondSchema = z.strictObject({ inviteId: id, accept: z.boolean() });
const inviteCancelSchema = z.strictObject({ inviteId: id });
const LOBBY_ROOM = 'lobby';
const LOBBY_THROTTLE_MS = 1_000;

type AppSocket = Socket & { data: { user?: User } };

/**
 * Live table transport. Authenticates at the handshake (`auth: { token }`);
 * the global authentication guard re-checks the token on every message.
 * Every table event is authorized against the caller's seat.
 */
@WebSocketGateway({ namespace: '/game', cors: { origin: true } })
export class GameGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  private readonly log = new Logger(GameGateway.name);
  private readonly chatLimiter = new ChatRateLimiter();
  @WebSocketServer() server!: Namespace;

  constructor(
    private readonly tables: TablesService,
    private readonly wallet: WalletService,
    private readonly wsAuth: WsAuthenticator,
    private readonly presence: PresenceService,
    private readonly invites: InvitesService,
    @Optional() private readonly privacy?: PrivacyService,
  ) {}

  /** Private, non-table event (tableId '', sequence 0). */
  private userEvent(userId: string, type: ServerEventName, payload: unknown): void {
    const event: GameEvent = {
      eventId: crypto.randomUUID(),
      tableId: '',
      sequence: 0,
      private: true,
      serverTimestamp: Date.now(),
      type,
      payload,
    };
    this.server.to(`user:${userId}`).emit(type, event);
  }

  private lobbyEvent(): GameEvent {
    return {
      eventId: crypto.randomUUID(),
      tableId: '',
      sequence: 0,
      serverTimestamp: Date.now(),
      type: ServerEvents.LobbyUpdate,
      payload: this.presence.lobby(),
    };
  }

  afterInit(): void {
    this.tables.setBroadcaster({
      toTable: (tableId, event) => this.server.to(`table:${tableId}`).emit(event.type, event),
      toUser: (userId, event) => this.server.to(`user:${userId}`).emit(event.type, event),
    });
    this.wallet.changes.subscribe(({ userId, balance, version }) =>
      this.userEvent(userId, ServerEvents.WalletUpdated, { balance, version }),
    );
    this.invites.notify = (userId, type, payload) => this.userEvent(userId, type, payload);
    UserNotifier.attach(this.server); // account events (friends, email) + presence for the social modules
    // Live lobby: seat counts, table status and who's online, at most once a second.
    merge(this.tables.changes, this.presence.changes)
      .pipe(throttleTime(LOBBY_THROTTLE_MS, undefined, { leading: true, trailing: true }))
      .subscribe(() => {
        const ev = this.lobbyEvent();
        this.server.to(LOBBY_ROOM).emit(ev.type, ev);
      });
  }

  async handleConnection(client: AppSocket): Promise<void> {
    const result = await this.wsAuth.authenticateConnection(client);
    if (!result) return; // closed by the authenticator
    const user = result.user as User;
    client.data.user = user;
    // Per-socket flood protection: 20-message burst, 10/s sustained. Over the
    // limit, the packet is dropped and its ack (if any) gets RATE_LIMITED.
    const bucket = new TokenBucket(SOCKET_BURST, SOCKET_RATE_PER_SECOND);
    client.use((packet, next) => {
      if (bucket.take()) return next();
      const ack = packet[packet.length - 1];
      if (typeof ack === 'function') (ack as (a: Ack) => void)({ ok: false, error: 'RATE_LIMITED' });
    });
    await client.join(`user:${user.id}`);
    this.presence.connect(user, client.id);
    for (const t of this.tables.tablesOf(user.id)) {
      await client.join(`table:${t.id}`);
      t.markConnected(user.id, true);
    }
    // Requests that arrived while they were away.
    for (const invite of this.invites.pendingFor(user.id)) this.userEvent(user.id, ServerEvents.InviteReceived, { invite });
  }

  async handleDisconnect(client: AppSocket): Promise<void> {
    const user = client.data.user;
    if (!user) return;
    if (!this.presence.disconnect(user.id, client.id)) return;
    for (const t of this.tables.tablesOf(user.id)) t.markConnected(user.id, false);
    for (const t of this.tables.spectating(user.id)) t.removeSpectator(user.id);
  }

  @SubscribeMessage(ClientEvents.TableJoin)
  async join(@ConnectedSocket() client: AppSocket, @MessageBody() body: unknown): Promise<Ack<{ seat: number }>> {
    const user = client.data.user!;
    const p = joinSchema.safeParse(body);
    if (!p.success) return bad(p.error);
    if (isMaintenanceActive()) return { ok: false, error: 'MAINTENANCE' };
    const table = this.tables.find(p.data.tableId);
    if (!table) return { ok: false, error: 'TABLE_NOT_FOUND' };
    if (table.seatOf(user.id) === null) {
      const denied = this.tables.checkAccess(table, user.id, { pin: p.data.pin, inviteCode: p.data.inviteCode });
      if (denied) return { ok: false, error: denied };
    }
    try {
      await client.join(`table:${table.id}`);
      const seat = table.join({ userId: user.id, username: user.username, avatar: user.avatar }, p.data.buyIn, p.data.requestId, p.data.seat);
      if (table.config.kind === 'PRACTICE') table.fillWithBots(6);
      table.sendSnapshot(user.id);
      return { ok: true, data: { seat } };
    } catch (e) {
      if (table.seatOf(user.id) === null) await client.leave(`table:${table.id}`);
      return { ok: false, error: e instanceof TableError ? e.code : 'JOIN_FAILED' };
    }
  }

  @SubscribeMessage(ClientEvents.TableLeave)
  async leave(@ConnectedSocket() client: AppSocket, @MessageBody() body: unknown): Promise<Ack> {
    const user = client.data.user!;
    const p = leaveSchema.safeParse(body);
    if (!p.success) return bad(p.error);
    const table = this.tables.find(p.data.tableId);
    if (!table) return { ok: false, error: 'TABLE_NOT_FOUND' };
    const result = table.leave(user.id);
    const sockets = await this.server.in(`user:${user.id}`).fetchSockets();
    for (const s of sockets) s.leave(`table:${table.id}`);
    return { ok: true, data: result };
  }

  @SubscribeMessage(ClientEvents.GameAction)
  action(@ConnectedSocket() client: AppSocket, @MessageBody() body: unknown): Ack {
    const user = client.data.user!;
    const p = actionSchema.safeParse(body);
    if (!p.success) return bad(p.error);
    const table = this.tables.find(p.data.tableId);
    if (!table) return { ok: false, error: 'TABLE_NOT_FOUND' };
    const res = table.act(user.id, p.data);
    return res.ok ? { ok: true, data: { duplicate: !!res.duplicate } } : { ok: false, error: res.error };
  }

  @SubscribeMessage(ClientEvents.GameReconnect)
  async reconnect(@ConnectedSocket() client: AppSocket, @MessageBody() body: unknown): Promise<Ack> {
    const user = client.data.user!;
    const p = reconnectSchema.safeParse(body);
    if (!p.success) return bad(p.error);
    const table = this.tables.find(p.data.tableId);
    if (!table) return { ok: false, error: 'TABLE_NOT_FOUND' };
    if (table.seatOf(user.id) === null) {
      if (!table.isSpectator(user.id)) return { ok: false, error: 'NOT_SEATED' };
      await client.join(`table:${table.id}`);
      table.sendSnapshot(user.id);
      return { ok: true };
    }
    await client.join(`table:${table.id}`);
    table.markConnected(user.id, true);
    table.sitIn(user.id, false);
    table.sendSnapshot(user.id);
    return { ok: true };
  }

  @SubscribeMessage(ClientEvents.ChatSend)
  chat(@ConnectedSocket() client: AppSocket, @MessageBody() body: unknown): Ack {
    const user = client.data.user!;
    const p = chatSchema.safeParse(body);
    if (!p.success) return bad(p.error);
    const table = this.tables.find(p.data.tableId);
    if (!table || table.seatOf(user.id) === null) return { ok: false, error: 'NOT_SEATED' };
    if (!this.chatLimiter.allow(user.id)) return { ok: false, error: 'RATE_LIMITED' };
    const privacy = this.privacy;
    // Blocked pairs never see each other's table chat.
    const clean = moderateChat(p.data.text);
    chatViolations.note('TABLE', user.id, table.id, p.data.text, clean);
    table.chat(user.id, user.username, p.data.messageId, clean, privacy ? (r) => !privacy.isBlocked(user.id, r) : undefined);
    return { ok: true };
  }

  @SubscribeMessage(ClientEvents.ReactionSend)
  reaction(@ConnectedSocket() client: AppSocket, @MessageBody() body: unknown): Ack {
    const user = client.data.user!;
    const p = reactionSchema.safeParse(body);
    if (!p.success) return bad(p.error);
    const table = this.tables.find(p.data.tableId);
    // Spectators may react (not chat).
    if (!table || (table.seatOf(user.id) === null && !table.isSpectator(user.id))) return { ok: false, error: 'NOT_SEATED' };
    if (!this.tables.canReact(user.id, p.data.code)) return { ok: false, error: 'EMOTE_PACK_REQUIRED' };
    if (!this.chatLimiter.allow(user.id)) return { ok: false, error: 'RATE_LIMITED' };
    table.react(user.id, p.data.code);
    return { ok: true };
  }

  /** Watch a table read-only: public events + a snapshot without cards. */
  @SubscribeMessage(ExtraClientEvents.TableSpectate)
  async spectate(@ConnectedSocket() client: AppSocket, @MessageBody() body: unknown): Promise<Ack<{ spectators: number }>> {
    const user = client.data.user!;
    const p = spectateSchema.safeParse(body);
    if (!p.success) return bad(p.error);
    if (isMaintenanceActive()) return { ok: false, error: 'MAINTENANCE' };
    const table = this.tables.find(p.data.tableId);
    if (!table) return { ok: false, error: 'TABLE_NOT_FOUND' };
    if (table.seatOf(user.id) === null) {
      const denied = this.tables.checkAccess(table, user.id, { pin: p.data.pin, inviteCode: p.data.inviteCode, spectate: true });
      if (denied) return { ok: false, error: denied };
      if (!table.addSpectator(user.id)) return { ok: false, error: 'SPECTATORS_FULL' };
    }
    await client.join(`table:${table.id}`);
    table.sendSnapshot(user.id);
    return { ok: true, data: { spectators: table.spectatorCount() } };
  }

  @SubscribeMessage(ExtraClientEvents.TableUnspectate)
  async unspectate(@ConnectedSocket() client: AppSocket, @MessageBody() body: unknown): Promise<Ack> {
    const user = client.data.user!;
    const p = unspectateSchema.safeParse(body);
    if (!p.success) return bad(p.error);
    const table = this.tables.find(p.data.tableId);
    if (!table) return { ok: false, error: 'TABLE_NOT_FOUND' };
    table.removeSpectator(user.id);
    if (table.seatOf(user.id) === null) {
      const sockets = await this.server.in(`user:${user.id}`).fetchSockets();
      for (const s of sockets) s.leave(`table:${table.id}`);
    }
    return { ok: true };
  }

  @SubscribeMessage(ExtraClientEvents.TableSitOut)
  sitOut(@ConnectedSocket() client: AppSocket, @MessageBody() body: unknown): Ack {
    const p = sitOutSchema.safeParse(body);
    if (!p.success) return bad(p.error);
    const table = this.tables.find(p.data.tableId);
    if (!table || !table.sitOut(client.data.user!.id, p.data.nextHand)) return { ok: false, error: 'NOT_SEATED' };
    return { ok: true };
  }

  @SubscribeMessage(ExtraClientEvents.TableSitIn)
  sitInMsg(@ConnectedSocket() client: AppSocket, @MessageBody() body: unknown): Ack {
    const p = tableOnly.safeParse(body);
    if (!p.success) return bad(p.error);
    const table = this.tables.find(p.data.tableId);
    if (!table || table.seatOf(client.data.user!.id) === null) return { ok: false, error: 'NOT_SEATED' };
    return table.sitIn(client.data.user!.id, true) ? { ok: true } : { ok: false, error: 'CANNOT_SIT_IN' };
  }

  @SubscribeMessage(ExtraClientEvents.TableSettings)
  settings(@ConnectedSocket() client: AppSocket, @MessageBody() body: unknown): Ack {
    const p = settingsSchema.safeParse(body);
    if (!p.success) return bad(p.error);
    const table = this.tables.find(p.data.tableId);
    if (!table || !table.setSeatSettings(client.data.user!.id, p.data)) return { ok: false, error: 'NOT_ALLOWED' };
    return { ok: true };
  }

  @SubscribeMessage(ExtraClientEvents.TableAddChips)
  addChips(@ConnectedSocket() client: AppSocket, @MessageBody() body: unknown): Ack<{ added: number; queued: number }> {
    const p = addChipsSchema.safeParse(body);
    if (!p.success) return bad(p.error);
    const table = this.tables.find(p.data.tableId);
    if (!table) return { ok: false, error: 'TABLE_NOT_FOUND' };
    return this.tableCall(() => table.addChips(client.data.user!.id, p.data.amount));
  }

  @SubscribeMessage(ExtraClientEvents.RoomStart)
  roomStart(@ConnectedSocket() client: AppSocket, @MessageBody() body: unknown): Ack {
    const p = tableOnly.safeParse(body);
    if (!p.success) return bad(p.error);
    const table = this.tables.find(p.data.tableId);
    if (!table) return { ok: false, error: 'TABLE_NOT_FOUND' };
    return this.tableCall(() => table.startRoom(client.data.user!.id));
  }

  @SubscribeMessage(ExtraClientEvents.RoomUpdate)
  roomUpdate(@ConnectedSocket() client: AppSocket, @MessageBody() body: unknown): Ack {
    const p = roomUpdateSchema.safeParse(body);
    if (!p.success) return bad(p.error);
    const table = this.tables.find(p.data.tableId);
    if (!table) return { ok: false, error: 'TABLE_NOT_FOUND' };
    const userId = client.data.user!.id;
    return this.tableCall(() => {
      table.updateRoom(userId, { smallBlind: p.data.smallBlind, maxSeats: p.data.maxSeats, turnSeconds: p.data.turnSeconds });
      if (p.data.pin !== undefined) this.tables.setPin(table, userId, p.data.pin);
    });
  }

  @SubscribeMessage(ExtraClientEvents.RoomKick)
  async roomKick(@ConnectedSocket() client: AppSocket, @MessageBody() body: unknown): Promise<Ack> {
    const p = roomKickSchema.safeParse(body);
    if (!p.success) return bad(p.error);
    const table = this.tables.find(p.data.tableId);
    if (!table) return { ok: false, error: 'TABLE_NOT_FOUND' };
    const res = this.tableCall(() => table.kick(client.data.user!.id, p.data.userId));
    if (res.ok) {
      const sockets = await this.server.in(`user:${p.data.userId}`).fetchSockets();
      for (const s of sockets) s.leave(`table:${table.id}`);
    }
    return res;
  }

  @SubscribeMessage(ExtraClientEvents.RoomReady)
  roomReady(@ConnectedSocket() client: AppSocket, @MessageBody() body: unknown): Ack {
    const p = roomReadySchema.safeParse(body);
    if (!p.success) return bad(p.error);
    const table = this.tables.find(p.data.tableId);
    if (!table || !table.setReady(client.data.user!.id, p.data.ready)) return { ok: false, error: 'NOT_SEATED' };
    return { ok: true };
  }

  private tableCall<T>(fn: () => T): Ack<T> {
    try {
      const data = fn();
      return data === undefined ? { ok: true } : { ok: true, data };
    } catch (e) {
      if (e instanceof TableError) return { ok: false, error: e.code };
      if (e instanceof Error && 'getStatus' in e) return { ok: false, error: e.message };
      return { ok: false, error: 'FAILED' };
    }
  }

  @SubscribeMessage(ClientEvents.LobbySubscribe)
  async lobbySubscribe(@ConnectedSocket() client: AppSocket): Promise<Ack> {
    await client.join(LOBBY_ROOM);
    const ev = this.lobbyEvent();
    client.emit(ev.type, ev);
    return { ok: true };
  }

  @SubscribeMessage(ClientEvents.LobbyUnsubscribe)
  async lobbyUnsubscribe(@ConnectedSocket() client: AppSocket): Promise<Ack> {
    await client.leave(LOBBY_ROOM);
    return { ok: true };
  }

  @SubscribeMessage(ClientEvents.InviteSend)
  inviteSend(@ConnectedSocket() client: AppSocket, @MessageBody() body: unknown): Ack<{ inviteId: string; tableId: string }> {
    const user = client.data.user!;
    const p = inviteSendSchema.safeParse(body);
    if (!p.success) return bad(p.error);
    if (!this.chatLimiter.allow(`invite:${user.id}`)) return { ok: false, error: 'RATE_LIMITED' };
    try {
      const invite = this.invites.send(user, p.data.toUserId, p.data.requestId, p.data.tableId);
      return { ok: true, data: { inviteId: invite.inviteId, tableId: invite.table.tableId } };
    } catch (e) {
      return { ok: false, error: inviteErrorCode(e) };
    }
  }

  @SubscribeMessage(ClientEvents.InviteRespond)
  inviteRespond(@ConnectedSocket() client: AppSocket, @MessageBody() body: unknown): Ack<{ tableId: string }> {
    const p = inviteRespondSchema.safeParse(body);
    if (!p.success) return bad(p.error);
    try {
      const r = this.invites.respond(client.data.user!, p.data.inviteId, p.data.accept);
      return { ok: true, data: { tableId: r.tableId } };
    } catch (e) {
      return { ok: false, error: inviteErrorCode(e) };
    }
  }

  @SubscribeMessage(ClientEvents.InviteCancel)
  inviteCancel(@ConnectedSocket() client: AppSocket, @MessageBody() body: unknown): Ack {
    const p = inviteCancelSchema.safeParse(body);
    if (!p.success) return bad(p.error);
    try {
      this.invites.cancel(client.data.user!, p.data.inviteId);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: inviteErrorCode(e) };
    }
  }
}

function bad(error: z.ZodError): Ack<never> {
  return { ok: false, error: `INVALID_PAYLOAD: ${error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}` };
}
