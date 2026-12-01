import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { Subject } from 'rxjs';
import type { GameEvent, HandResult, ServerEventName, TableKind, TableSummary } from '../../contracts/game.contracts.js';
import type {
  InviteLinkPreview,
  InviteLinkResponse,
  StakeBand,
  TableAccessError,
} from '../../contracts/progression.contracts.js';
import type { User } from '../users/users.repository.js';
import { WalletService } from '../wallet/wallet.service.js';
import { NotEnoughChipsException } from './insufficient-chips.js';
import { stakeBand, STAKE_BANDS, templateConfig } from './stakes.js';
import { TableTemplatesService } from './table-templates.service.js';
import {
  DEFAULT_TIMINGS,
  Table,
  type HandSummary,
  type PlayerDecoration,
  type TableConfig,
  type TableIO,
  type TableTimings,
} from './table.js';

/** Fan-out target, set by the gateway once the socket server exists. */
export interface Broadcaster {
  toTable(tableId: string, event: GameEvent): void;
  toUser(userId: string, event: GameEvent): void;
}

export interface HandRecord {
  handId: string;
  tableId: string;
  tableName: string;
  finishedAt: number;
  result: HandResult;
}

/** Emitted once per finished hand (all table kinds). */
export interface FinishedHand {
  tableId: string;
  tableName: string;
  kind: TableKind;
  result: HandResult;
  summary: HandSummary;
}

export type HandListener = (hand: FinishedHand) => void;


const MAX_HISTORY_PER_USER = 50;
const MAX_REPLAYS = 5_000;
const IDLE_PRIVATE_MS = 30 * 60 * 1000;
export const INVITE_LINK_TTL_MS = 24 * 60 * 60 * 1000;
const INVITE_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
const MAX_LINKS_PER_USER = 20;
const PIN_MAX_FAILS = 5;
const PIN_LOCK_MS = 10 * 60 * 1000;

interface InviteLink {
  code: string;
  tableId: string;
  createdBy: { userId: string; username: string };
  expiresAt: number;
  /** The room's own code (shown to the host as roomCode). */
  room?: boolean;
}

@Injectable()
export class TablesService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(TablesService.name);
  private readonly tables = new Map<string, Table>();
  private readonly history = new Map<string, HandRecord[]>();
  private broadcaster: Broadcaster | null = null;
  /** Emits a tableId whenever seats or status change (lobby feed listens, throttled). */
  readonly changes = new Subject<string>();
  private sweeper: NodeJS.Timeout | null = null;
  private readonly handListeners: HandListener[] = [];
  private decorator: ((userId: string) => PlayerDecoration) | null = null;
  private themeLookup: ((userId: string) => string) | null = null;
  /** Friends lookup (accounts/social module provides it); default: nobody. */
  private friendsOf: (userId: string) => string[] = () => [];
  /** Hands played per table size, per user (preferred seats for recommendations). */
  private readonly seatPrefs = new Map<string, Record<2 | 6 | 9, number>>();
  /** Users let into a PIN-protected table without the PIN (owner, invitees, invite links). */
  private readonly grants = new Map<string, Set<string>>();
  private readonly pinFails = new Map<string, { fails: number; lockedUntil: number }>();
  private readonly links = new Map<string, InviteLink>();
  /** Hand replays by handId (bounded; oldest evicted). */
  private readonly replays = new Map<string, HandSummary>();
  /** Premium emote check (cosmetics); default: everything allowed. */
  private reactionGate: (userId: string, code: string) => boolean = () => true;
  /** Finish times of recent hands (metrics: hands per minute). */
  private readonly recentHands: number[] = [];
  handsTotal = 0;
  timings: TableTimings = {
    ...DEFAULT_TIMINGS,
    turnMs: (Number(process.env.TURN_SECONDS) || DEFAULT_TIMINGS.turnMs / 1000) * 1000,
  };

  readonly templates: TableTemplatesService;
  /** Tables an admin asked to close once the current hand settles. */
  private readonly closing = new Set<string>();

  constructor(
    private readonly wallet: WalletService,
    @Optional() templates?: TableTemplatesService,
  ) {
    this.templates = templates ?? new TableTemplatesService();
  }

  onModuleInit(): void {
    for (const t of this.templates.list()) if (t.enabled && t.seeded) this.create(this.templates.configOf(t));
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref();
  }

  onModuleDestroy(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    for (const t of this.tables.values()) t.close();
  }

  setBroadcaster(b: Broadcaster): void {
    this.broadcaster = b;
  }

  /** Progression/fraud/tournaments subscribe here. Listener errors are logged, never thrown into the table loop. */
  onHandFinished(listener: HandListener): () => void {
    this.handListeners.push(listener);
    return () => {
      const i = this.handListeners.indexOf(listener);
      if (i >= 0) this.handListeners.splice(i, 1);
    };
  }

  /** Cosmetics/level/VIP lookup shown on seats (set by the progression layer). */
  setPlayerDecorator(fn: (userId: string) => PlayerDecoration): void {
    this.decorator = fn;
  }

  setThemeLookup(fn: (userId: string) => string): void {
    this.themeLookup = fn;
  }

  setReactionGate(fn: (userId: string, code: string) => boolean): void {
    this.reactionGate = fn;
  }

  canReact(userId: string, code: string): boolean {
    try {
      return this.reactionGate(userId, code);
    } catch {
      return false;
    }
  }

  setFriendsLookup(fn: (userId: string) => string[]): void {
    this.friendsOf = fn;
  }

  friends(userId: string): Set<string> {
    try {
      return new Set(this.friendsOf(userId));
    } catch {
      return new Set();
    }
  }

  /** Table size this user plays most (null without history). */
  preferredSeats(userId: string): 2 | 6 | 9 | null {
    const p = this.seatPrefs.get(userId);
    if (!p) return null;
    const best = ([2, 6, 9] as const).reduce((a, b) => (p[b] > p[a] ? b : a));
    return p[best] > 0 ? best : null;
  }

  /** User-level event (tableId '', sequence 0, private) to all of the user's sockets. */
  notifyUser(userId: string, type: string, payload: unknown): void {
    this.broadcaster?.toUser(userId, {
      eventId: randomUUID(),
      tableId: '',
      sequence: 0,
      private: true,
      serverTimestamp: Date.now(),
      type: type as ServerEventName,
      payload,
    });
  }

  // ------------------------------------------------------------ queries --

  get(tableId: string): Table {
    const t = this.tables.get(tableId);
    if (!t) throw new NotFoundException('Table not found');
    return t;
  }

  find(tableId: string): Table | undefined {
    return this.tables.get(tableId);
  }

  /** Summary with stake band; the host also sees the room code. */
  summaryOf(t: Table, viewerId?: string): TableSummary {
    const base: TableSummary = { ...t.summary(), stakes: stakeBand(t.config.bigBlind) };
    if (viewerId && t.config.kind === 'PRIVATE' && t.isHost(viewerId)) base.roomCode = this.roomCode(t);
    return base;
  }

  /** The private room's shareable code (an invite link owned by the host, renewed when it expires). */
  roomCode(t: Table, now = Date.now()): string {
    const existing = [...this.links.values()].find((l) => l.tableId === t.id && l.room && l.expiresAt > now);
    if (existing) return existing.code;
    const link = this.newLink(t.id, { userId: t.config.ownerId ?? '', username: '' }, now);
    link.room = true;
    return link.code;
  }

  /** room:update pin (null removes it). Host only. */
  setPin(t: Table, userId: string, pin: string | null): void {
    if (!t.isHost(userId)) throw new ForbiddenException('HOST_ONLY');
    if (pin) t.config.pin = pin;
    else delete t.config.pin;
    this.changes.next(t.id);
  }

  replayFor(handId: string, userId: string) {
    const r = this.replays.get(handId);
    if (!r) throw new NotFoundException('Hand not found');
    const me = r.participants.find((p) => p.userId === userId);
    if (!me) throw new ForbiddenException('Only players dealt into this hand can view its replay');
    const shown = new Set(r.steps.filter((s) => s.type === 'SHOWDOWN').map((s) => (s as { seat: number }).seat));
    return {
      handId,
      tableId: r.tableId,
      tableName: r.tableName,
      kind: r.kind,
      handNumber: r.handNumber,
      smallBlind: r.smallBlind,
      bigBlind: r.bigBlind,
      dealerSeat: r.dealerSeat,
      smallBlindSeat: r.smallBlindSeat,
      bigBlindSeat: r.bigBlindSeat,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
      mySeat: me.seat,
      players: r.participants.map((p) => ({
        seat: p.seat,
        userId: p.userId,
        username: p.username,
        isBot: p.isBot,
        startStack: p.startStack,
        endStack: p.endStack,
        // Own cards, or cards shown at showdown. Never anyone else's mucked cards.
        holeCards: p.userId === userId || shown.has(p.seat) ? p.holeCards.slice() : null,
      })),
      steps: r.steps,
    };
  }

  listPublic(filter: { stakes?: StakeBand; seats?: 2 | 6 | 9 } = {}): TableSummary[] {
    return [...this.tables.values()]
      .filter((t) => t.config.kind === 'CASH')
      .filter((t) => !filter.stakes || stakeBand(t.config.bigBlind) === filter.stakes)
      .filter((t) => !filter.seats || t.config.maxSeats === filter.seats)
      .map((t) => this.summaryOf(t))
      .sort((a, b) => a.bigBlind - b.bigBlind || a.maxSeats - b.maxSeats);
  }

  tablesOf(userId: string): Table[] {
    return [...this.tables.values()].filter((t) => t.seatOf(userId) !== null);
  }

  spectating(userId: string): Table[] {
    return [...this.tables.values()].filter((t) => t.isSpectator(userId));
  }

  handsOf(userId: string): HandRecord[] {
    return (this.history.get(userId) ?? []).slice().reverse();
  }

  stats() {
    const all = [...this.tables.values()];
    return { tables: all.length, activeTables: all.filter((t) => t.humans() > 0).length };
  }

  /** Tables per kind, for metrics. */
  countsByKind(): Record<TableKind, number> {
    const out: Record<TableKind, number> = { CASH: 0, PRACTICE: 0, PRIVATE: 0, TOURNAMENT: 0 };
    for (const t of this.tables.values()) out[t.config.kind]++;
    return out;
  }

  handsPerMinute(now = Date.now()): number {
    while (this.recentHands.length && now - this.recentHands[0] > 60_000) this.recentHands.shift();
    return this.recentHands.length;
  }

  /** Cheapest minimum buy-in of any cash table a player could sit at. */
  cheapestBuyIn(): number {
    const mins = [...this.tables.values()].filter((t) => t.config.kind === 'CASH').map((t) => t.config.minBuyIn);
    mins.push(...this.templates.list().filter((t) => t.enabled).map((t) => t.minBuyIn));
    return Math.min(...mins);
  }

  // ------------------------------------------------------------ commands --

  create(cfg: Omit<TableConfig, 'id'>): Table {
    const config: TableConfig = { ...cfg, id: randomUUID() };
    const t = new Table(config, this.io(), this.timings);
    this.tables.set(config.id, t);
    return t;
  }

  /** Account deleted: stand up everywhere (chips cash out to the ledger), stop watching, drop history. */
  forgetUser(userId: string): void {
    for (const t of this.tables.values()) {
      t.removeSpectator(userId);
      if (t.seatOf(userId) !== null) t.leave(userId);
    }
    for (const g of this.grants.values()) g.delete(userId);
    this.history.delete(userId);
    this.seatPrefs.delete(userId);
  }

  // -------------------------------------------------------------- admin --

  all(): Table[] {
    return [...this.tables.values()];
  }

  isClosing(tableId: string): boolean {
    return this.closing.has(tableId);
  }

  /**
   * Admin close. NOW: the hand in progress is voided (each seat gets back the
   * stack it started the hand with, the pot is never paid) and everyone is
   * cashed out. AFTER_HAND: dealing stops; the table closes when the running
   * hand settles (immediately when none is running).
   */
  adminClose(tableId: string, mode: 'AFTER_HAND' | 'NOW'): { closed: boolean; pending: boolean; cashedOut: number } {
    const t = this.get(tableId);
    if (mode === 'AFTER_HAND' && t.handInProgress()) {
      this.closing.add(tableId);
      t.setPaused(true);
      return { closed: false, pending: true, cashedOut: 0 };
    }
    const before = t.config.kind === 'CASH' || t.config.kind === 'PRIVATE' ? t.humanSeatStacks() : 0;
    this.remove(tableId);
    return { closed: true, pending: false, cashedOut: before };
  }

  /** Admin kick: fold if needed, cash out (now or after the hand). */
  adminKick(tableId: string, userId: string): ReturnType<Table['leave']> {
    const t = this.get(tableId);
    if (t.seatOf(userId) === null) throw new NotFoundException('Player is not seated at this table');
    const r = t.leave(userId);
    this.notifyUser(userId, 'table:kicked', { tableId, reason: 'ADMIN' });
    return r;
  }

  /** Close and forget a table (tournament finished). */
  remove(tableId: string): void {
    const t = this.tables.get(tableId);
    if (!t) return;
    t.close();
    this.tables.delete(tableId);
    this.grants.delete(tableId);
    this.changes.next(tableId);
  }

  createPrivate(owner: User, input: { name: string; smallBlind: number; maxSeats: 2 | 6 | 9; pin?: string; waitForHost?: boolean }): TableSummary {
    const bb = input.smallBlind * 2;
    const t = this.create({
      name: input.name,
      kind: 'PRIVATE',
      maxSeats: input.maxSeats,
      smallBlind: input.smallBlind,
      bigBlind: bb,
      minBuyIn: bb * 20,
      maxBuyIn: bb * 100,
      ownerId: owner.id,
      waitForHost: input.waitForHost ?? true,
      ...(input.pin ? { pin: input.pin } : {}),
    });
    this.grantAccess(t.id, owner.id);
    return this.summaryOf(t, owner.id);
  }

  /**
   * Picks a table for the user; practice always gets a fresh bot table.
   * Optional stake/seat preference; picks by bankroll, then fullness, and
   * opens a new table from the stake template when none matches.
   */
  quickPlay(
    user: User,
    kind: Exclude<TableKind, 'PRIVATE' | 'TOURNAMENT'>,
    pref: { stakes?: StakeBand; seats?: 2 | 6 | 9 } = {},
  ): { tableId: string; reason: string } {
    const seated = this.tablesOf(user.id).find(
      (t) =>
        t.config.kind === kind &&
        (!pref.stakes || stakeBand(t.config.bigBlind) === pref.stakes) &&
        (!pref.seats || t.config.maxSeats === pref.seats),
    );
    if (seated) return { tableId: seated.id, reason: 'You are already seated here' };

    if (kind === 'PRACTICE') {
      const t = this.create({ name: 'Practice Table', kind: 'PRACTICE', maxSeats: 6, smallBlind: 50, bigBlind: 100, minBuyIn: 10_000, maxBuyIn: 10_000 });
      return { tableId: t.id, reason: 'Practice table with bots (no real chips)' };
    }

    const balance = this.wallet.getBalance(user.id).balance;
    const matches = (t: Table) =>
      t.config.kind === 'CASH' &&
      (!pref.stakes || stakeBand(t.config.bigBlind) === pref.stakes) &&
      (!pref.seats || t.config.maxSeats === pref.seats);
    const open = [...this.tables.values()].filter((t) => matches(t) && t.seatedCount() < t.config.maxSeats && t.config.minBuyIn <= balance);
    // Stakes where a minimum buy-in uses at most a third of the bankroll, when there are any.
    const comfortable = open.filter((t) => t.config.minBuyIn * 3 <= balance);
    const friends = this.friends(user.id);
    const friendCount = (t: Table) => (friends.size ? t.seatedUserIds().filter((u) => friends.has(u)).length : 0);
    const withFriends = open.filter((t) => friendCount(t) > 0);
    const seatsWanted = pref.seats ?? this.preferredSeats(user.id) ?? 6;
    const candidates = (withFriends.length ? withFriends : comfortable.length ? comfortable : open)
      // Friends first, then the requested/usual format, then busier tables, then higher stakes.
      .sort(
        (a, b) =>
          friendCount(b) - friendCount(a) ||
          Number(b.config.maxSeats === seatsWanted) - Number(a.config.maxSeats === seatsWanted) ||
          b.seatedCount() - a.seatedCount() ||
          b.config.bigBlind - a.config.bigBlind,
      );
    if (candidates.length) {
      const pick = candidates[0];
      const reason = friendCount(pick) > 0
        ? 'Your friends are here'
        : comfortable.includes(pick)
          ? 'Best match for your bankroll'
          : 'Closest stakes you can afford';
      return { tableId: pick.id, reason };
    }

    // Nothing open: spin up a table from the stake template.
    const seats = pref.seats ?? 6;
    let band = pref.stakes;
    if (!band) {
      const affordable = STAKE_BANDS.filter((b) => templateConfig(b, seats).minBuyIn <= balance);
      const comfy = affordable.filter((b) => templateConfig(b, seats).minBuyIn * 3 <= balance);
      band = comfy.at(-1) ?? affordable[0];
    }
    if (!band) throw new NotEnoughChipsException('Not enough chips for any table — try Practice or claim your daily reward');
    const cfg = templateConfig(band, seats);
    if (balance < cfg.minBuyIn) throw new NotEnoughChipsException(`Not enough chips for ${band} stakes (minimum buy-in ${cfg.minBuyIn})`);
    return { tableId: this.create(cfg).id, reason: `New ${band} stakes table opened for you` };
  }

  /**
   * Table for a play invite: the sender's current cash/private table if it has
   * a free seat for the invitee, otherwise a fresh private table they own.
   */
  tableForInvite(from: User, requestedTableId?: string): Table {
    if (requestedTableId) {
      const t = this.get(requestedTableId);
      if (t.config.kind === 'PRACTICE') throw new BadRequestException('Practice tables are bots-only — invite to a cash or private table');
      if (t.config.kind === 'TOURNAMENT') throw new BadRequestException('Tournament seats are assigned by the tournament');
      if (t.seatedCount() >= t.config.maxSeats) throw new BadRequestException('Table is full');
      return t;
    }
    const current = this.tablesOf(from.id).find(
      (t) => (t.config.kind === 'CASH' || t.config.kind === 'PRIVATE') && t.seatedCount() < t.config.maxSeats,
    );
    if (current) return current;
    const created = this.createPrivate(from, { name: `${from.username}'s Table`, smallBlind: 50, maxSeats: 6 });
    return this.get(created.tableId);
  }

  // ------------------------------------------------------------ access ---

  grantAccess(tableId: string, userId: string): void {
    let set = this.grants.get(tableId);
    if (!set) this.grants.set(tableId, (set = new Set()));
    set.add(userId);
  }

  hasAccess(table: Table, userId: string): boolean {
    return table.config.ownerId === userId || table.seatOf(userId) !== null || !!this.grants.get(table.id)?.has(userId);
  }

  /**
   * Can this user sit at (or watch) the table? Returns null when allowed,
   * otherwise an error code for the socket ack. A valid invite code or the
   * right PIN grants lasting access to that table.
   */
  checkAccess(table: Table, userId: string, opts: { pin?: string; inviteCode?: string; spectate?: boolean } = {}, now = Date.now()): TableAccessError | null {
    if (table.config.kind === 'TOURNAMENT') {
      return opts.spectate || table.seatOf(userId) !== null ? null : 'TOURNAMENT_SEATS_ASSIGNED';
    }
    if (table.isBanned(userId)) return 'KICKED';
    if (opts.inviteCode) {
      const link = this.links.get(opts.inviteCode.toUpperCase());
      if (link && link.tableId === table.id && link.expiresAt > now) {
        this.grantAccess(table.id, userId);
        return null;
      }
      if (!table.config.pin) return 'INVITE_INVALID';
    }
    if (!table.config.pin || this.hasAccess(table, userId)) return null;
    const key = `${table.id}:${userId}`;
    const state = this.pinFails.get(key);
    if (state && state.lockedUntil > now) return 'PIN_LOCKED';
    if (!opts.pin) return 'PIN_REQUIRED';
    const ok = opts.pin.length === table.config.pin.length && timingSafeEqual(Buffer.from(opts.pin), Buffer.from(table.config.pin));
    if (!ok) {
      const fails = (state && state.lockedUntil <= now && state.lockedUntil !== 0 ? 0 : (state?.fails ?? 0)) + 1;
      this.pinFails.set(key, { fails, lockedUntil: fails >= PIN_MAX_FAILS ? now + PIN_LOCK_MS : 0 });
      return fails >= PIN_MAX_FAILS ? 'PIN_LOCKED' : 'WRONG_PIN';
    }
    this.pinFails.delete(key);
    this.grantAccess(table.id, userId);
    return null;
  }

  // ------------------------------------------------------------ invite links --

  createInviteLink(user: User, tableId: string, now = Date.now()): InviteLinkResponse {
    const t = this.get(tableId);
    if (t.config.kind !== 'PRIVATE') throw new BadRequestException('Invite links are for private tables');
    if (t.config.ownerId !== user.id && t.seatOf(user.id) === null) throw new ForbiddenException('Only the host or seated players can share this table');
    for (const [code, l] of this.links) if (l.expiresAt <= now) this.links.delete(code);
    const mine = [...this.links.values()].filter((l) => l.createdBy.userId === user.id);
    if (mine.length >= MAX_LINKS_PER_USER) throw new BadRequestException('Too many active invite links');
    const link = this.newLink(tableId, { userId: user.id, username: user.username }, now);
    return { code: link.code, url: `pokerverse://join/${link.code}`, tableId, expiresAt: link.expiresAt };
  }

  private newLink(tableId: string, createdBy: InviteLink['createdBy'], now: number): InviteLink {
    let code: string;
    do code = Array.from({ length: 6 }, () => INVITE_CODE_ALPHABET[randomInt(INVITE_CODE_ALPHABET.length)]).join('');
    while (this.links.has(code));
    const link: InviteLink = { code, tableId, createdBy, expiresAt: now + INVITE_LINK_TTL_MS };
    this.links.set(code, link);
    return link;
  }

  private liveLink(code: string, now: number): { link: InviteLink; table: Table } {
    const link = this.links.get(code.toUpperCase());
    const table = link && link.expiresAt > now ? this.tables.get(link.tableId) : undefined;
    if (!link || !table) throw new NotFoundException('Invite link not found or expired');
    return { link, table };
  }

  previewInviteLink(code: string, now = Date.now()): InviteLinkPreview {
    const { link, table } = this.liveLink(code, now);
    const c = table.config;
    return {
      code: link.code,
      expiresAt: link.expiresAt,
      createdBy: link.createdBy,
      table: {
        tableId: table.id,
        name: c.name,
        kind: c.kind,
        maxSeats: c.maxSeats,
        seated: table.seatedCount(),
        smallBlind: c.smallBlind,
        bigBlind: c.bigBlind,
        minBuyIn: c.minBuyIn,
        maxBuyIn: c.maxBuyIn,
      },
    };
  }

  /** Accepting a link lets the user in without the PIN; the app then emits table:join. */
  acceptInviteLink(user: User, code: string, now = Date.now()): { tableId: string } {
    const { table } = this.liveLink(code, now);
    if (table.isBanned(user.id)) throw new ForbiddenException('You were removed from this room');
    this.grantAccess(table.id, user.id);
    return { tableId: table.id };
  }

  // ------------------------------------------------------------ internals --

  private io(): TableIO {
    return {
      publish: (tableId, event) => this.broadcaster?.toTable(tableId, event),
      sendToUser: (userId, event) => this.broadcaster?.toUser(userId, event),
      buyIn: (userId, amount, key, tableId) =>
        this.wallet.apply({ userId, amount: -amount, type: 'TABLE_BUY_IN', reference: `table:${tableId}`, idempotencyKey: key }),
      cashOut: (userId, amount, key, tableId) =>
        this.wallet.apply({ userId, amount, type: 'TABLE_CASH_OUT', reference: `table:${tableId}`, idempotencyKey: key }),
      recordHand: (tableId, result, summary) => this.recordHand(tableId, result, summary),
      changed: (tableId) => this.changes.next(tableId),
      decorate: (userId) => this.decorator?.(userId) ?? {},
      balance: (userId) => this.wallet.getBalance(userId).balance,
      themeOf: (userId) => this.themeLookup?.(userId) ?? 'felt_emerald',
    };
  }

  private recordHand(tableId: string, result: HandResult, summary?: HandSummary): void {
    // Admin "close after this hand": settle first (finishHand updates stacks), then close.
    if (this.closing.has(tableId)) {
      setImmediate(() => {
        if (this.closing.delete(tableId)) this.remove(tableId);
      });
    }
    const t = this.tables.get(tableId);
    const rec: HandRecord = { handId: result.handId, tableId, tableName: t?.config.name ?? '', finishedAt: Date.now(), result };
    let fresh = false;
    for (const d of result.deltas) {
      if (d.userId.startsWith('bot:')) continue;
      const list = this.history.get(d.userId) ?? [];
      if (list.some((r) => r.result.handId === result.handId)) continue; // replay-safe
      fresh = true;
      if (t) {
        const prefs = this.seatPrefs.get(d.userId) ?? { 2: 0, 6: 0, 9: 0 };
        prefs[t.config.maxSeats]++;
        this.seatPrefs.set(d.userId, prefs);
      }
      list.push(rec);
      if (list.length > MAX_HISTORY_PER_USER) list.shift();
      this.history.set(d.userId, list);
    }
    if (!fresh && result.deltas.some((d) => !d.userId.startsWith('bot:'))) return; // already processed
    this.handsTotal++;
    this.recentHands.push(rec.finishedAt);
    this.handsPerMinute(rec.finishedAt);
    if (!summary || !t) return;
    this.replays.set(result.handId, summary);
    if (this.replays.size > MAX_REPLAYS) this.replays.delete(this.replays.keys().next().value!);
    const hand: FinishedHand = { tableId, tableName: t.config.name, kind: t.config.kind, result, summary };
    for (const l of this.handListeners) {
      try {
        l(hand);
      } catch (e) {
        this.log.error(`Hand listener failed for hand ${result.handId}: ${(e as Error).message}`);
      }
    }
  }

  /** Close abandoned practice and private tables. */
  private sweep(): void {
    const now = Date.now();
    for (const t of this.tables.values()) t.standIdle(now);
    for (const t of this.tables.values()) {
      const idle = t.isIdle();
      if ((t.config.kind === 'PRACTICE' && idle) || (t.config.kind === 'PRIVATE' && idle && now - t.lastActivity > IDLE_PRIVATE_MS)) {
        t.close();
        this.tables.delete(t.id);
        this.grants.delete(t.id);
        this.changes.next(t.id);
        this.log.debug(`Closed idle ${t.config.kind} table ${t.id}`);
      }
    }
    for (const [code, l] of this.links) if (l.expiresAt <= now || !this.tables.has(l.tableId)) this.links.delete(code);
  }
}
