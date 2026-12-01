import { randomUUID } from 'node:crypto';
import {
  type TableDesign,
  ServerEvents,
  type ActionType,
  type GameActionPayload,
  type GameEvent,
  type HandResult,
  type LegalActions,
  type PokerTableState,
  type PublicPlayerState,
  type ReactionCode,
  type ServerEventName,
  type SnapshotPayload,
  type TableKind,
  type TableStatus,
  type TableSummary,
} from '../../contracts/game.contracts.js';
import { PokerHand, type EngineEvent, type PlayerAction } from '../poker-engine/poker-hand.js';
import { decideBotAction } from './bot-brain.js';

export interface TableConfig {
  id: string;
  name: string;
  kind: TableKind;
  maxSeats: 2 | 6 | 9;
  smallBlind: number;
  bigBlind: number;
  minBuyIn: number;
  maxBuyIn: number;
  ownerId?: string;
  /** Private tables: optional 4–8 digit PIN (checked by TablesService, never sent to clients). */
  pin?: string;
  /** TOURNAMENT tables: everyone starts with this many tournament chips (no wallet). */
  startingStack?: number;
  /** Private rooms: hold the first deal until the host presses Start. */
  waitForHost?: boolean;
  /** Tournament ante per player. */
  ante?: number;
  /** Cash tables from an admin template: per-table turn timer. */
  turnSeconds?: number;
  /** Admin table template this table was opened from. */
  templateId?: string;
  /** Admin-chosen look, sent to clients. */
  design?: TableDesign;
}

/** Extra public fields for a seated human (cosmetics, level, VIP). */
export interface PlayerDecoration {
  frame?: string;
  cardBack?: string;
  chipSkin?: string;
  level?: number;
  vip?: boolean;
}

export type BettingStreet = 'PREFLOP' | 'FLOP' | 'TURN' | 'RIVER';

export interface HandActionRecord {
  seat: number;
  userId: string;
  street: BettingStreet;
  type: ActionType;
  /** Chips added by this action. */
  amount: number;
  /** ms from the turn starting to the action (humans acting themselves only). */
  latencyMs: number | null;
  timedOut: boolean;
}

export interface HandParticipant {
  seat: number;
  userId: string;
  isBot: boolean;
  startStack: number;
  endStack: number;
  sawFlop: boolean;
  wentAllIn: boolean;
  folded: boolean;
  /** Server-only (replay shows them to their owner, or when shown at showdown). */
  holeCards: string[];
  username: string;
}

export type ReplayStep =
  | { type: 'BLINDS'; at: number; smallBlind: { seat: number; amount: number } | null; bigBlind: { seat: number; amount: number } }
  | { type: 'ACTION'; at: number; seat: number; street: BettingStreet; action: ActionType; amount: number; timedOut: boolean }
  | { type: 'STREET'; at: number; street: 'FLOP' | 'TURN' | 'RIVER'; cards: string[] }
  | { type: 'SHOWDOWN'; at: number; seat: number; cards: string[]; handName: string }
  | { type: 'AWARD'; at: number; potIndex: number; amount: number; winners: { seat: number; amount: number }[]; handName: string | null };

/** Everything progression / fraud / tournaments need about a finished hand. */
export interface HandSummary {
  tableId: string;
  kind: TableKind;
  smallBlind: number;
  bigBlind: number;
  participants: HandParticipant[];
  /** In order. */
  actions: HandActionRecord[];
  /** Users whose stack hit 0 in this hand. */
  busted: string[];
  startedAt: number;
  finishedAt: number;
  handNumber: number;
  tableName: string;
  dealerSeat: number;
  smallBlindSeat: number | null;
  bigBlindSeat: number;
  /** Public action log for replays (hole cards are NOT in here). */
  steps: ReplayStep[];
}

export const MAX_SPECTATORS = 50;
/** Sitting out longer than this on a cash/private table stands you up (chips cashed out). */
export const SIT_OUT_STAND_MS = 10 * 60 * 1000;
/** Auto-rebuy when the stack falls below this share of the max buy-in. */
export const AUTO_REBUY_THRESHOLD = 0.25;
const RECENT_WINDOW_MS = 30 * 60 * 1000;

export interface TableTimings {
  turnMs: number;
  startDelayMs: number;
  nextHandDelayMs: number;
  botMinMs: number;
  botMaxMs: number;
}

export const DEFAULT_TIMINGS: TableTimings = {
  turnMs: 20_000,
  startDelayMs: 2_500,
  nextHandDelayMs: 5_000,
  botMinMs: 900,
  botMaxMs: 2_200,
};

/** Side effects a table needs; implemented by TablesService, faked in tests. */
export interface TableIO {
  publish(tableId: string, event: GameEvent): void;
  sendToUser(userId: string, event: GameEvent): void;
  /** Move chips wallet -> table. Throws when the wallet can't cover it. */
  buyIn(userId: string, amount: number, idempotencyKey: string, tableId: string): void;
  /** Move chips table -> wallet. */
  cashOut(userId: string, amount: number, idempotencyKey: string, tableId: string): void;
  recordHand(tableId: string, result: HandResult, summary?: HandSummary): void;
  /** Seats/status changed: lobby views should refresh (callers throttle). */
  changed?(tableId: string): void;
  /** Cosmetics/level/VIP shown on a human's seat. */
  decorate?(userId: string): PlayerDecoration;
  /** Equipped TABLE_THEME of a user (snapshot myTheme). */
  themeOf?(userId: string): string;
  /** Wallet balance (auto-rebuy / top-up never asks for more than this). */
  balance?(userId: string): number;
}

export interface JoiningUser {
  userId: string;
  username: string;
  avatar: string;
  isBot?: boolean;
}

interface Seat extends JoiningUser {
  seat: number;
  stack: number;
  isBot: boolean;
  connected: boolean;
  sittingOut: boolean;
  timeouts: number;
  leaveAfterHand: boolean;
  lastAction: PublicPlayerState['lastAction'];
  /** Asked to sit out (explicitly); reconnecting doesn't deal them back in. */
  explicitSitOut?: boolean;
  sitOutNextHand?: boolean;
  sittingOutSince?: number;
  autoRebuy?: boolean;
  autoTopUpTo?: number;
  /** Chips asked for with table:addchips during a hand. */
  pendingAdd?: number;
  topUps?: number;
  ready?: boolean;
}

export class TableError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const BOT_NAMES = ['Ruby', 'Maverick', 'Luna', 'Ace', 'Viktor', 'Sakura', 'Diego', 'Nova', 'Blaze'];
const MAX_SEEN_ACTIONS = 2_000;

/**
 * One live poker table: seats, the hand loop, server-side turn deadlines and
 * event fan-out. The PokerHand engine is the rules authority; this class only
 * routes inputs to it and publishes sanitized results.
 */
export class Table {
  readonly config: TableConfig;
  private readonly seats: (Seat | null)[];
  private hand: PokerHand | null = null;
  private handNumber = 0;
  private dealerSeat: number | null = null;
  private status: TableStatus = 'WAITING';
  private version = 0;
  private sequence = 0;
  private turnDeadline: number | null = null;
  private turnTimer: NodeJS.Timeout | null = null;
  private botTimer: NodeJS.Timeout | null = null;
  private loopTimer: NodeJS.Timeout | null = null;
  private readonly seenActions = new Set<string>();
  private closed = false;
  private readonly spectators = new Set<string>();
  private turnStartedAt = 0;
  private handStartedAt = 0;
  private handActions: HandActionRecord[] = [];
  private steps: ReplayStep[] = [];
  private sawFlop = new Set<number>();
  private pendingBlinds: { smallBlind: number; bigBlind: number; ante: number } | null = null;
  /** Finished hands in the last 30 minutes (table details). */
  /** Users the host kicked from this room. */
  private readonly banned = new Set<string>();
  private turnMsOverride: number | null = null;
  private readonly recent: { at: number; pot: number; dealt: number; sawFlop: number }[] = [];
  lastActivity = Date.now();

  constructor(
    config: TableConfig,
    private readonly io: TableIO,
    private readonly timings: TableTimings = DEFAULT_TIMINGS,
  ) {
    this.config = config;
    this.seats = Array.from({ length: config.maxSeats }, () => null);
  }

  // ------------------------------------------------------------ queries --

  get id(): string {
    return this.config.id;
  }

  seatOf(userId: string): number | null {
    const s = this.seats.find((x) => x?.userId === userId);
    return s ? s.seat : null;
  }

  humans(): number {
    return this.seats.filter((s) => s && !s.isBot).length;
  }

  seatedCount(): number {
    return this.seats.filter(Boolean).length;
  }

  isIdle(): boolean {
    return this.humans() === 0;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Humans with chips still seated (tournaments: players left). */
  playersWithChips(): { userId: string; stack: number }[] {
    return this.seats.filter((s): s is Seat => !!s && s.stack > 0).map((s) => ({ userId: s.userId, stack: s.stack }));
  }

  seatedUserIds(): string[] {
    return this.seats.filter((s): s is Seat => !!s).map((s) => s.userId);
  }

  /** Avg pot, hands/hour and % of dealt players who saw the flop over the last 30 minutes. */
  recentStats(now = Date.now()): { hands: number; avgPot: number; handsPerHour: number; playersPerFlopPct: number } {
    while (this.recent.length && now - this.recent[0].at > RECENT_WINDOW_MS) this.recent.shift();
    const n = this.recent.length;
    const dealt = this.recent.reduce((s, r) => s + r.dealt, 0);
    const flop = this.recent.reduce((s, r) => s + r.sawFlop, 0);
    return {
      hands: n,
      avgPot: n ? Math.round(this.recent.reduce((s, r) => s + r.pot, 0) / n) : 0,
      handsPerHour: n * (3_600_000 / RECENT_WINDOW_MS),
      playersPerFlopPct: dealt ? Math.round((flop / dealt) * 1000) / 10 : 0,
    };
  }

  /** Public seat list for table details. */
  seatList(): { seat: number; userId: string; username: string; avatar: string; stack: number; isBot: boolean; status: PublicPlayerState['status'] }[] {
    return this.publicState().players.map((p) => ({ seat: p.seat, userId: p.userId, username: p.username, avatar: p.avatar, stack: p.stack, isBot: p.isBot, status: p.status }));
  }

  spectatorCount(): number {
    return this.spectators.size;
  }

  isSpectator(userId: string): boolean {
    return this.spectators.has(userId);
  }

  /** Read-only watcher. Returns false when the table is full of spectators. */
  addSpectator(userId: string): boolean {
    if (this.spectators.has(userId)) return true;
    if (this.spectators.size >= MAX_SPECTATORS) return false;
    this.spectators.add(userId);
    this.touch();
    return true;
  }

  removeSpectator(userId: string): void {
    if (this.spectators.delete(userId)) this.touch();
  }

  /** New blinds from the next hand on (tournament levels). */
  setBlinds(smallBlind: number, bigBlind: number, ante = 0): void {
    if (this.handLive()) this.pendingBlinds = { smallBlind, bigBlind, ante };
    else {
      this.config.smallBlind = smallBlind;
      this.config.bigBlind = bigBlind;
      this.config.ante = ante;
      this.version++;
    }
  }

  /** Tournament balancing: take a player (and their chips) off this table between hands. */
  extractPlayer(userId: string): { userId: string; username: string; avatar: string; stack: number } | null {
    const seat = this.seatOf(userId);
    if (seat === null || this.handLive()) return null;
    const s = this.seats[seat]!;
    this.seats[seat] = null;
    this.touch();
    this.publish(ServerEvents.PlayerLeft, { seat, userId });
    return { userId: s.userId, username: s.username, avatar: s.avatar, stack: s.stack };
  }

  /** Tournament balancing: seat a moved player with their stack (random free seat). */
  seatWithStack(user: JoiningUser, stack: number, random: () => number = Math.random): number {
    if (this.config.kind !== 'TOURNAMENT') throw new TableError('NOT_ALLOWED_ON_THIS_TABLE');
    const free = this.seats.map((s, i) => (s ? -1 : i)).filter((i) => i >= 0);
    if (!free.length) throw new TableError('TABLE_FULL');
    const seat = free[Math.floor(random() * free.length)];
    this.seats[seat] = {
      ...user,
      seat,
      stack,
      isBot: false,
      connected: true,
      sittingOut: false,
      timeouts: 0,
      leaveAfterHand: false,
      lastAction: null,
    };
    this.touch();
    this.publish(ServerEvents.PlayerJoined, { player: this.publicState().players.find((p) => p.seat === seat)! });
    this.scheduleStart();
    return seat;
  }

  /** Chips humans hold in their seats between hands (what a close would cash out now; mid-hand: the stacks they started it with). */
  humanSeatStacks(): number {
    return this.seats.reduce((sum, s) => sum + (s && !s.isBot ? s.stack : 0), 0);
  }

  /** Chips of humans at this table right now, including what they committed to the live pot. */
  humanChipsInPlay(): number {
    return this.publicState().players.filter((p) => !p.isBot).reduce((sum, p) => sum + p.stack + p.totalCommitted, 0);
  }

  get currentHandNumber(): number {
    return this.handNumber;
  }

  handInProgress(): boolean {
    return this.handLive();
  }

  /** Hold or release dealing (tournament balancing / breaks). */
  setPaused(paused: boolean): void {
    this.paused = paused;
    if (!paused) this.scheduleStart();
  }

  private paused = false;

  summary(): TableSummary {
    return {
      tableId: this.id,
      name: this.config.name,
      kind: this.config.kind,
      maxSeats: this.config.maxSeats,
      seated: this.seatedCount(),
      players: this.seats
        .filter((s): s is Seat => !!s)
        .map((s) => ({ userId: s.userId, username: s.username, avatar: s.avatar, isBot: s.isBot })),
      smallBlind: this.config.smallBlind,
      bigBlind: this.config.bigBlind,
      minBuyIn: this.config.minBuyIn,
      maxBuyIn: this.config.maxBuyIn,
      status: this.status,
      spectators: this.spectators.size,
      ...(this.config.kind === 'PRIVATE' && this.config.ownerId ? { hostUserId: this.config.ownerId, waitingForHost: !!this.config.waitForHost } : {}),
      ...(this.config.pin ? { requiresPin: true } : {}),
      ...(this.config.design ? { design: this.config.design } : {}),
    };
  }

  publicState(): PokerTableState {
    const h = this.hand;
    const players: PublicPlayerState[] = [];
    for (const s of this.seats) {
      if (!s) continue;
      const v = h?.playerView(s.seat) ?? null;
      const inHand = !!v && this.handLive();
      players.push({
        seat: s.seat,
        userId: s.userId,
        username: s.username,
        avatar: s.avatar,
        stack: inHand ? v.stack : s.stack,
        betThisRound: inHand ? v.bet : 0,
        totalCommitted: inHand ? v.committed : 0,
        status: inHand ? v.status : s.sittingOut ? 'SITTING_OUT' : 'WAITING',
        hasCards: inHand ? v.hasCards : false,
        connected: s.connected,
        isBot: s.isBot,
        lastAction: inHand ? v.lastAction : s.lastAction,
        ...(s.isBot ? {} : this.decoration(s.userId)),
        ...(this.config.waitForHost ? { ready: !!s.ready } : {}),
      });
    }
    const live = h && this.handLive();
    return {
      tableId: this.id,
      name: this.config.name,
      kind: this.config.kind,
      handId: h?.handId ?? null,
      handNumber: this.handNumber,
      version: this.version,
      sequence: this.sequence,
      status: this.status,
      maxSeats: this.config.maxSeats,
      smallBlind: this.config.smallBlind,
      bigBlind: this.config.bigBlind,
      minBuyIn: this.config.minBuyIn,
      maxBuyIn: this.config.maxBuyIn,
      dealerSeat: this.dealerSeat,
      smallBlindSeat: h?.smallBlindSeat ?? null,
      bigBlindSeat: h?.bigBlindSeat ?? null,
      currentTurnSeat: live ? h.turnSeat : null,
      turnDeadline: live ? this.turnDeadline : null,
      communityCards: h && (live || this.status === 'FINISHED') ? h.communityCards : [],
      pot: live ? h.totalPot() : 0,
      pots: live ? h.pots() : [],
      currentBet: live ? h.currentBetAmount : 0,
      minRaiseTo: live ? h.minRaiseTo : this.config.bigBlind,
      players,
      ...(this.config.kind === 'PRIVATE' && this.config.ownerId ? { hostUserId: this.config.ownerId, waitingForHost: !!this.config.waitForHost } : {}),
      ...(this.config.design ? { design: this.config.design } : {}),
    };
  }

  snapshotFor(userId: string): SnapshotPayload {
    const mySeat = this.seatOf(userId);
    const h = this.hand;
    const inHand = h && mySeat !== null && this.handLive() && h.seats.includes(mySeat);
    return {
      state: this.publicState(),
      myCards: inHand ? h.holeCards(mySeat) : null,
      mySeat,
      legalActions: inHand ? h.legalActions(mySeat) : null,
      ...this.themeFor(userId),
    };
  }

  private themeFor(viewerId: string): { myTheme?: string } {
    const owner = this.config.kind === 'PRIVATE' && this.config.ownerId ? this.config.ownerId : viewerId;
    const theme = this.io.themeOf?.(owner);
    return theme ? { myTheme: theme } : {};
  }

  // ------------------------------------------------------------ commands --

  join(user: JoiningUser, buyIn: number | undefined, requestId: string, preferredSeat?: number): number {
    this.assertOpen();
    if (this.banned.has(user.userId)) throw new TableError('KICKED');
    const existing = this.seatOf(user.userId);
    if (existing !== null) {
      this.markConnected(user.userId, true);
      this.sitIn(user.userId, false);
      return existing; // idempotent re-join
    }
    const free = this.seats.map((s, i) => (s ? -1 : i)).filter((i) => i >= 0);
    if (!free.length) throw new TableError('TABLE_FULL');
    const seat = preferredSeat !== undefined && free.includes(preferredSeat) ? preferredSeat : free[0];
    const isBot = !!user.isBot;

    let stack: number;
    if (this.config.kind === 'PRACTICE') {
      stack = this.config.maxBuyIn; // practice chips: never touch the wallet
    } else if (this.config.kind === 'TOURNAMENT') {
      if (isBot) throw new TableError('BOTS_NOT_ALLOWED');
      stack = this.config.startingStack ?? this.config.minBuyIn; // entry fee was paid at registration
    } else {
      if (isBot) throw new TableError('BOTS_NOT_ALLOWED');
      stack = buyIn ?? this.config.minBuyIn;
      if (!Number.isSafeInteger(stack) || stack < this.config.minBuyIn || stack > this.config.maxBuyIn) {
        throw new TableError('INVALID_BUY_IN');
      }
      try {
        this.io.buyIn(user.userId, stack, `buyin:${this.id}:${user.userId}:${requestId}`, this.id);
      } catch {
        throw new TableError('INSUFFICIENT_CHIPS');
      }
    }

    this.spectators.delete(user.userId);
    const s: Seat = {
      ...user,
      seat,
      stack,
      isBot,
      connected: true,
      sittingOut: false,
      timeouts: 0,
      leaveAfterHand: false,
      lastAction: null,
    };
    this.seats[seat] = s;
    this.touch();
    this.publish(ServerEvents.PlayerJoined, { player: this.publicState().players.find((p) => p.seat === seat)! });
    this.scheduleStart();
    return seat;
  }

  /**
   * Stand up. Mid-hand an active player folds (now, or when the action
   * reaches them); chips are cashed out after settlement (`cashOutPending`).
   */
  leave(userId: string): { foldedCurrentHand: boolean; cashedOut: number; cashOutPending: boolean } {
    this.removeSpectator(userId);
    const seat = this.seatOf(userId);
    if (seat === null) return { foldedCurrentHand: false, cashedOut: 0, cashOutPending: false };
    const s = this.seats[seat]!;
    const h = this.hand;
    if (h && this.handLive() && h.seats.includes(seat) && h.playerView(seat)!.status === 'ACTIVE') {
      s.leaveAfterHand = true;
      if (h.turnSeat === seat) this.applyAction(seat, { type: 'FOLD' }, null, false);
      else s.sittingOut = true; // folded automatically when the action reaches them
      // The hand may have ended on that fold, in which case the seat is gone and cashed out.
      const gone = this.seatOf(userId) === null;
      return { foldedCurrentHand: true, cashedOut: gone ? this.lastCashOut.get(userId) ?? 0 : 0, cashOutPending: !gone };
    }
    if (h && this.handLive() && h.seats.includes(seat)) {
      // Folded or all-in: stays until settlement so chips land in the right place.
      s.leaveAfterHand = true;
      return { foldedCurrentHand: false, cashedOut: 0, cashOutPending: true };
    }
    return { foldedCurrentHand: false, cashedOut: this.removeSeat(seat), cashOutPending: false };
  }

  private readonly lastCashOut = new Map<string, number>();

  /** table:sitout — now (auto check/fold if in a hand) or after the current hand. */
  sitOut(userId: string, nextHand: boolean, now = Date.now()): boolean {
    const seat = this.seatOf(userId);
    if (seat === null) return false;
    const s = this.seats[seat]!;
    s.explicitSitOut = true;
    const inHand = !!this.hand && this.handLive() && this.hand.seats.includes(seat);
    if (nextHand && inHand) s.sitOutNextHand = true;
    else {
      s.sittingOut = true;
      s.sittingOutSince ??= now;
    }
    this.version++;
    this.touch();
    return true;
  }

  /** Auto-rebuy / top-up preferences for this seat (cash & private tables). */
  setSeatSettings(userId: string, settings: { autoRebuy: boolean; autoTopUpTo?: number }): boolean {
    const seat = this.seatOf(userId);
    if (seat === null || (this.config.kind !== 'CASH' && this.config.kind !== 'PRIVATE')) return false;
    const s = this.seats[seat]!;
    s.autoRebuy = settings.autoRebuy;
    s.autoTopUpTo = settings.autoTopUpTo === undefined ? undefined : Math.min(this.config.maxBuyIn, Math.max(this.config.minBuyIn, settings.autoTopUpTo));
    return true;
  }

  /**
   * table:addchips. Between hands the chips move at once; during a hand they
   * are queued and added when it ends. Never above the max buy-in.
   */
  addChips(userId: string, amount: number): { added: number; queued: number } {
    const seat = this.seatOf(userId);
    if (seat === null) throw new TableError('NOT_SEATED');
    if (this.config.kind !== 'CASH' && this.config.kind !== 'PRIVATE') throw new TableError('NOT_ALLOWED_ON_THIS_TABLE');
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new TableError('INVALID_AMOUNT');
    const s = this.seats[seat]!;
    const inHand = !!this.hand && this.handLive() && this.hand.seats.includes(seat);
    if (inHand) {
      s.pendingAdd = Math.min((s.pendingAdd ?? 0) + amount, this.config.maxBuyIn);
      return { added: 0, queued: s.pendingAdd };
    }
    s.pendingAdd = (s.pendingAdd ?? 0) + amount;
    return { added: this.topUp(s), queued: 0 };
  }

  private turnMs(): number {
    return this.turnMsOverride ?? (this.config.turnSeconds ? this.config.turnSeconds * 1000 : this.timings.turnMs);
  }

  // ------------------------------------------------------------ private room --

  isHost(userId: string): boolean {
    return this.config.ownerId === userId;
  }

  isBanned(userId: string): boolean {
    return this.banned.has(userId);
  }

  /** room:start: the host deals the first hand (≥ 2 players with chips). */
  startRoom(userId: string): void {
    if (this.config.kind !== 'PRIVATE') throw new TableError('NOT_A_PRIVATE_ROOM');
    if (!this.isHost(userId)) throw new TableError('HOST_ONLY');
    if (!this.config.waitForHost) throw new TableError('ALREADY_STARTED');
    if (this.eligible().length < 2) throw new TableError('NEED_TWO_PLAYERS');
    this.config.waitForHost = false;
    this.version++;
    this.touch();
    this.publish(ServerEvents.TableResync, { state: this.publicState() });
    this.scheduleStart();
  }

  /** room:update: host only, before the start or between hands. */
  updateRoom(
    userId: string,
    patch: { smallBlind?: number; maxSeats?: 2 | 6 | 9; turnSeconds?: number },
  ): void {
    if (this.config.kind !== 'PRIVATE') throw new TableError('NOT_A_PRIVATE_ROOM');
    if (!this.isHost(userId)) throw new TableError('HOST_ONLY');
    if (this.handLive()) throw new TableError('HAND_IN_PROGRESS');
    if (patch.maxSeats !== undefined && patch.maxSeats !== this.config.maxSeats) {
      const occupied = this.seats.map((s, i) => (s ? i : -1)).filter((i) => i >= 0);
      if (occupied.length > patch.maxSeats) throw new TableError('TOO_MANY_SEATED');
      // Compact players into the first seats when shrinking.
      const players = this.seats.filter((s): s is Seat => !!s);
      const size = patch.maxSeats;
      if (occupied.some((i) => i >= size)) players.forEach((p, i) => (p.seat = i));
      const next: (Seat | null)[] = Array.from({ length: size }, () => null);
      for (const p of players) next[p.seat] = p;
      this.seats.length = 0;
      this.seats.push(...next);
      this.config.maxSeats = size;
      if (this.dealerSeat !== null && this.dealerSeat >= size) this.dealerSeat = null;
    }
    if (patch.smallBlind !== undefined) {
      const bb = patch.smallBlind * 2;
      Object.assign(this.config, { smallBlind: patch.smallBlind, bigBlind: bb, minBuyIn: bb * 20, maxBuyIn: bb * 100 });
    }
    if (patch.turnSeconds !== undefined) this.turnMsOverride = patch.turnSeconds * 1000;
    this.version++;
    this.touch();
    this.publish(ServerEvents.TableResync, { state: this.publicState() });
  }

  /** room:kick: cash them out and keep them out of this room. */
  kick(hostId: string, userId: string): ReturnType<Table['leave']> {
    if (this.config.kind !== 'PRIVATE') throw new TableError('NOT_A_PRIVATE_ROOM');
    if (!this.isHost(hostId)) throw new TableError('HOST_ONLY');
    if (hostId === userId) throw new TableError('CANNOT_KICK_SELF');
    this.banned.add(userId);
    this.spectators.delete(userId);
    return this.leave(userId);
  }

  /** room:ready toggle shown on the seat. */
  setReady(userId: string, ready: boolean): boolean {
    const seat = this.seatOf(userId);
    if (seat === null) return false;
    this.seats[seat]!.ready = ready;
    this.version++;
    this.touch();
    this.publish(ServerEvents.TableResync, { state: this.publicState() });
    return true;
  }

  /** Stand up players who sat out too long (cash/private). Returns who was stood up. */
  standIdle(now = Date.now()): string[] {
    if (this.config.kind !== 'CASH' && this.config.kind !== 'PRIVATE') return [];
    const out: string[] = [];
    for (const s of this.seats) {
      if (!s || s.isBot) continue;
      if (!s.sittingOut) {
        delete s.sittingOutSince;
        continue;
      }
      s.sittingOutSince ??= now;
      if (now - s.sittingOutSince >= SIT_OUT_STAND_MS) {
        out.push(s.userId);
        this.leave(s.userId);
      }
    }
    return out;
  }

  /** Between hands: queued add-chips, auto-rebuy and top-up, in one wallet movement per hand. */
  private topUp(s: Seat): number {
    if (s.isBot || (this.config.kind !== 'CASH' && this.config.kind !== 'PRIVATE')) return 0;
    const max = this.config.maxBuyIn;
    let target = s.stack + (s.pendingAdd ?? 0);
    if (s.autoTopUpTo && s.stack < s.autoTopUpTo) target = Math.max(target, s.autoTopUpTo);
    if (s.autoRebuy && s.stack < max * AUTO_REBUY_THRESHOLD) target = Math.max(target, max);
    s.pendingAdd = 0;
    let add = Math.min(target, max) - s.stack;
    const balance = this.io.balance?.(s.userId);
    if (balance !== undefined) add = Math.min(add, balance);
    if (add <= 0) return 0;
    s.topUps = (s.topUps ?? 0) + 1;
    try {
      this.io.buyIn(s.userId, add, `topup:${this.id}:${s.userId}:${this.handNumber}:${s.topUps}`, this.id);
    } catch {
      return 0;
    }
    s.stack += add;
    if (s.sittingOut && !s.explicitSitOut && !s.leaveAfterHand) {
      s.sittingOut = false;
      s.timeouts = 0;
    }
    this.version++;
    this.touch();
    this.publish('player:stack' as ServerEventName, { seat: s.seat, userId: s.userId, stack: s.stack, added: add });
    return add;
  }

  markConnected(userId: string, connected: boolean): void {
    const seat = this.seatOf(userId);
    if (seat === null) return;
    const s = this.seats[seat]!;
    if (s.connected === connected) return;
    s.connected = connected;
    if (connected) {
      if (!s.explicitSitOut) s.sittingOut = false;
      s.timeouts = 0;
      this.scheduleStart();
    }
    this.touch();
  }

  act(userId: string, p: GameActionPayload): { ok: true; duplicate?: boolean } | { ok: false; error: string } {
    const seat = this.seatOf(userId);
    if (seat === null) return { ok: false, error: 'NOT_SEATED' };
    if (this.seenActions.has(p.actionId)) return { ok: true, duplicate: true };
    const h = this.hand;
    const reject = (error: string) => {
      this.sendPrivate(userId, ServerEvents.ActionRejected, { actionId: p.actionId, reason: error, version: this.version });
      return { ok: false as const, error };
    };
    if (!h || !this.handLive()) return reject('NO_ACTIVE_HAND');
    if (p.handId !== h.handId) return reject('STALE_HAND');
    if (p.expectedVersion !== undefined && p.expectedVersion !== this.version) return reject('STALE_VERSION');
    const err = this.applyAction(seat, { type: p.action.type, amount: p.action.amount }, p.actionId, false);
    if (err) return reject(err);
    const s = this.seats[seat]!;
    s.timeouts = 0;
    if (!s.explicitSitOut) s.sittingOut = false;
    return { ok: true };
  }

  /**
   * Deal me in again. `explicit` = the player asked (table:sitin); reconnects
   * and re-joins pass false and don't undo an explicit sit-out.
   */
  sitIn(userId: string, explicit = true): boolean {
    const seat = this.seatOf(userId);
    const s = seat === null ? null : this.seats[seat];
    if (!s || s.leaveAfterHand || s.stack <= 0) return false;
    if (s.explicitSitOut && !explicit) return false;
    if (explicit) {
      s.explicitSitOut = false;
      s.sitOutNextHand = false;
    }
    if (s.sittingOut) {
      s.sittingOut = false;
      s.timeouts = 0;
      delete s.sittingOutSince;
      this.version++;
      this.touch();
    }
    this.scheduleStart();
    return true;
  }

  /**
   * Table chat. With `canSee`, the message goes privately to each seated
   * player/spectator allowed to see it (blocked pairs skipped) and does not
   * use a public sequence number; without it, it is a public event.
   */
  chat(userId: string, username: string, messageId: string, text: string, canSee?: (recipientId: string) => boolean): void {
    const payload = { messageId, userId, username, text, at: Date.now() };
    if (!canSee) {
      this.publish(ServerEvents.ChatMessage, payload);
      return;
    }
    const recipients = new Set<string>([...this.seats.filter((s): s is Seat => !!s && !s.isBot).map((s) => s.userId), ...this.spectators]);
    for (const r of recipients) if (r === userId || canSee(r)) this.sendPrivate(r, ServerEvents.ChatMessage, payload);
  }

  react(userId: string, code: ReactionCode): void {
    this.touchQuiet();
    this.publish(ServerEvents.Reaction, { seat: this.seatOf(userId), userId, code });
  }

  /** Practice tables: top up with bots so a single human always has a game. */
  fillWithBots(target: number): void {
    if (this.config.kind !== 'PRACTICE') return;
    const used = new Set(this.seats.filter(Boolean).map((s) => s!.username));
    while (this.seatedCount() < Math.min(target, this.config.maxSeats)) {
      const name = BOT_NAMES.find((n) => !used.has(n)) ?? `Bot${this.seatedCount()}`;
      used.add(name);
      this.join({ userId: `bot:${randomUUID()}`, username: name, avatar: 'bot', isBot: true }, undefined, 'bot');
    }
  }

  close(): void {
    this.closed = true;
    this.clearTimers();
    for (const s of this.seats) if (s) this.removeSeat(s.seat);
  }

  // ------------------------------------------------------------ hand loop --

  private scheduleStart(delay = this.timings.startDelayMs): void {
    if (this.closed || this.loopTimer || this.handLive() || this.config.waitForHost || this.paused) return;
    if (this.eligible().length < 2 || !this.hasActiveHuman()) {
      if (this.status === 'STARTING') this.status = 'WAITING';
      return;
    }
    this.status = 'STARTING';
    this.loopTimer = setTimeout(() => {
      this.loopTimer = null;
      this.startHand();
    }, delay);
  }

  private eligible(): Seat[] {
    // Tournament players are dealt in while away (blinded out, auto check/fold).
    const tournament = this.config.kind === 'TOURNAMENT';
    return this.seats.filter((s): s is Seat => !!s && s.stack > 0 && (tournament || !s.sittingOut) && !s.leaveAfterHand);
  }

  private hasActiveHuman(): boolean {
    if (this.config.kind === 'TOURNAMENT') return true;
    return this.seats.some((s) => s && !s.isBot && s.connected && !s.sittingOut && s.stack > 0);
  }

  private startHand(): void {
    const players = this.eligible();
    if (this.closed || this.paused || players.length < 2 || !this.hasActiveHuman()) {
      this.status = 'WAITING';
      this.bump();
      return;
    }
    if (this.pendingBlinds) {
      this.config.smallBlind = this.pendingBlinds.smallBlind;
      this.config.bigBlind = this.pendingBlinds.bigBlind;
      this.config.ante = this.pendingBlinds.ante;
      this.pendingBlinds = null;
    }
    this.handStartedAt = Date.now();
    this.handActions = [];
    this.sawFlop = new Set();
    const seatsInHand = players.map((s) => s.seat);
    this.dealerSeat = this.nextOf(this.dealerSeat ?? -1, seatsInHand);
    this.handNumber++;
    for (const s of this.seats) if (s) s.lastAction = null;
    this.hand = new PokerHand({
      handId: randomUUID(),
      handNumber: this.handNumber,
      players: players.map((s) => ({ seat: s.seat, userId: s.userId, stack: s.stack })),
      dealerSeat: this.dealerSeat,
      smallBlind: this.config.smallBlind,
      bigBlind: this.config.bigBlind,
      ante: this.config.ante ?? 0,
    });
    const events = this.hand.start();
    this.steps = [];
    for (const e of events) {
      if (e.type === 'BLINDS') this.steps.push({ type: 'BLINDS', at: this.handStartedAt, smallBlind: e.smallBlind, bigBlind: e.bigBlind });
    }
    this.status = 'PREFLOP';
    this.version++;
    this.touch();
    this.publish(ServerEvents.GameStarted, { state: this.publicState() });
    for (const s of players) {
      if (!s.isBot) this.sendPrivate(s.userId, ServerEvents.CardsPrivate, { seat: s.seat, cards: this.hand.holeCards(s.seat)! });
    }
    this.handleEngineEvents(events.filter((e) => e.type !== 'BLINDS' && e.type !== 'HOLE_CARDS'));
  }

  private nextOf(after: number, seats: number[]): number {
    const sorted = seats.slice().sort((a, b) => a - b);
    return sorted.find((s) => s > after) ?? sorted[0];
  }

  /** Returns an error code, or null when applied. */
  private applyAction(seat: number, action: PlayerAction, actionId: string | null, timedOut: boolean): string | null {
    const h = this.hand!;
    const res = h.act(seat, action);
    if (!res.ok) return res.error;
    if (actionId) this.rememberAction(actionId);
    this.clearTurnTimers();
    this.version++;
    this.touch();
    const acted = res.events.find((e) => e.type === 'ACTION');
    if (acted && acted.type === 'ACTION') {
      const actor = this.seats[seat]!;
      this.handActions.push({
        seat,
        userId: actor.userId,
        street: (['PREFLOP', 'FLOP', 'TURN', 'RIVER'].includes(this.status) ? this.status : 'RIVER') as BettingStreet,
        type: acted.action as ActionType,
        amount: acted.amount,
        latencyMs: actionId && !actor.isBot ? Date.now() - this.turnStartedAt : null,
        timedOut,
      });
      actor.lastAction = acted.action;
      const last = this.handActions[this.handActions.length - 1];
      this.steps.push({ type: 'ACTION', at: Date.now(), seat, street: last.street, action: last.type, amount: last.amount, timedOut });
      this.publish(ServerEvents.ActionAccepted, {
        seat,
        actionId,
        action: { type: acted.action as ActionType, amount: acted.amount },
        timedOut,
        state: this.publicState(),
      });
      this.publish(ServerEvents.PotUpdated, { pot: h.totalPot(), pots: h.pots() });
    }
    this.handleEngineEvents(res.events.filter((e) => e.type !== 'ACTION'));
    return null;
  }

  private handleEngineEvents(events: EngineEvent[]): void {
    const h = this.hand!;
    for (const e of events) {
      if (e.type === 'STREET') {
        if (e.street === 'FLOP') for (const seat of h.seats) if (h.playerView(seat)?.status !== 'FOLDED') this.sawFlop.add(seat);
        this.status = e.street;
        this.steps.push({ type: 'STREET', at: Date.now(), street: e.street, cards: e.cards });
        this.publish(ServerEvents.CardsCommunity, { street: e.street, cards: e.cards, board: h.communityCards });
      } else if (e.type === 'TURN') {
        this.startTurn(e.seat);
      } else if (e.type === 'FINISHED') {
        this.finishHand(e.result);
      }
    }
  }

  private startTurn(seat: number): void {
    const h = this.hand!;
    const s = this.seats[seat]!;
    this.turnStartedAt = Date.now();
    this.turnDeadline = this.turnStartedAt + this.turnMs();
    this.publish(ServerEvents.GameTurn, { seat, deadline: this.turnDeadline, legalActions: h.legalActions(seat)! });

    // Players who left or sat out mid-hand act instantly with the timeout rule.
    if (s.leaveAfterHand || (s.sittingOut && !s.isBot)) {
      this.botTimer = setTimeout(() => this.onTimeout(seat, true), 300);
      return;
    }
    this.turnTimer = setTimeout(() => this.onTimeout(seat, false), this.turnMs());
    if (s.isBot) {
      const delay = this.timings.botMinMs + Math.random() * (this.timings.botMaxMs - this.timings.botMinMs);
      this.botTimer = setTimeout(() => this.botAct(seat), delay);
    }
  }

  private botAct(seat: number): void {
    const h = this.hand;
    if (!h || h.turnSeat !== seat) return;
    const legal = h.legalActions(seat)!;
    const action = decideBotAction({ hole: h.holeCards(seat)!, board: h.communityCards, legal, pot: h.totalPot(), bigBlind: this.config.bigBlind });
    if (this.applyAction(seat, action, null, false)) this.applyAction(seat, h.timeoutAction(seat), null, false);
  }

  private onTimeout(seat: number, silent: boolean): void {
    const h = this.hand;
    if (!h || h.turnSeat !== seat) return;
    const s = this.seats[seat]!;
    if (!silent) {
      s.timeouts++;
      if (s.timeouts >= 2) s.sittingOut = true;
    }
    this.applyAction(seat, h.timeoutAction(seat), null, true);
  }

  private finishHand(result: HandResult): void {
    const h = this.hand!;
    const participants: HandParticipant[] = [];
    const finals = h.finalStacks();
    for (const seat of h.seats) {
      const s = this.seats[seat];
      const view = h.playerView(seat)!;
      const start = result.deltas.find((d) => d.seat === seat);
      participants.push({
        seat,
        userId: s?.userId ?? start?.userId ?? '',
        isBot: !!s?.isBot,
        startStack: (finals.get(seat) ?? 0) - (start?.delta ?? 0),
        endStack: finals.get(seat) ?? 0,
        sawFlop: this.sawFlop.has(seat),
        wentAllIn: view.status === 'ALL_IN' || this.handActions.some((a) => a.seat === seat && a.type === 'ALL_IN'),
        folded: view.status === 'FOLDED',
        holeCards: h.holeCards(seat) ?? [],
        username: s?.username ?? '',
      });
    }
    for (const [seat, stack] of finals) {
      const s = this.seats[seat];
      if (s) s.stack = stack;
    }
    this.status = 'FINISHED';
    this.touch();
    this.turnDeadline = null;
    this.clearTurnTimers();
    this.version++;
    const at = Date.now();
    for (const sd of result.showdown) this.steps.push({ type: 'SHOWDOWN', at, seat: sd.seat, cards: sd.cards, handName: sd.handName });
    for (const a of result.awards) {
      this.steps.push({ type: 'AWARD', at, potIndex: a.potIndex, amount: a.amount, winners: a.winners.map((w) => ({ seat: w.seat, amount: w.amount })), handName: a.handName });
    }
    const summary: HandSummary = {
      tableId: this.id,
      kind: this.config.kind,
      smallBlind: this.config.smallBlind,
      bigBlind: this.config.bigBlind,
      participants,
      actions: this.handActions,
      busted: participants.filter((p) => p.endStack === 0).map((p) => p.userId),
      startedAt: this.handStartedAt,
      finishedAt: at,
      handNumber: this.handNumber,
      tableName: this.config.name,
      dealerSeat: h.dealerSeat,
      smallBlindSeat: h.smallBlindSeat,
      bigBlindSeat: h.bigBlindSeat,
      steps: this.steps,
    };
    this.recent.push({
      at: summary.finishedAt,
      pot: result.awards.reduce((s, a) => s + a.amount, 0),
      dealt: participants.length,
      sawFlop: participants.filter((p) => p.sawFlop).length,
    });
    this.recentStats(summary.finishedAt);
    this.io.recordHand(this.id, result, summary);
    this.publish(ServerEvents.GameFinished, { result, state: this.publicState() });

    for (const s of this.seats) {
      if (!s) continue;
      if (s.leaveAfterHand) this.removeSeat(s.seat);
      else if (this.config.kind === 'TOURNAMENT' && s.stack === 0) this.removeSeat(s.seat); // eliminated
      else if (this.config.kind === 'PRACTICE' && s.stack < this.config.bigBlind * 10) s.stack = this.config.maxBuyIn; // free practice rebuy
      else if (s.stack === 0) s.sittingOut = true;
    }
    for (const s of this.seats) {
      if (!s) continue;
      if (s.sitOutNextHand) {
        s.sitOutNextHand = false;
        s.sittingOut = true;
        s.sittingOutSince ??= Date.now();
      }
      this.topUp(s);
    }
    if (this.config.kind === 'PRACTICE' && this.humans() > 0) this.fillWithBots(Math.min(this.config.maxSeats, 6));
    this.scheduleStart(this.timings.nextHandDelayMs);
  }

  private removeSeat(seat: number): number {
    const s = this.seats[seat];
    if (!s) return 0;
    this.seats[seat] = null;
    let cashed = 0;
    // Tournament chips are not wallet chips: nothing to cash out.
    if (!s.isBot && this.config.kind !== 'PRACTICE' && this.config.kind !== 'TOURNAMENT' && s.stack > 0) {
      this.io.cashOut(s.userId, s.stack, `cashout:${this.id}:${s.userId}:${this.handNumber}:${randomUUID()}`, this.id);
      cashed = s.stack;
    }
    this.lastCashOut.set(s.userId, cashed);
    // The host left: hand the room to the longest-seated remaining human.
    if (this.config.kind === 'PRIVATE' && this.config.ownerId === s.userId) {
      const next = this.seats.find((x) => x && !x.isBot);
      if (next) this.config.ownerId = next.userId;
    }
    if (this.lastCashOut.size > 100) this.lastCashOut.delete(this.lastCashOut.keys().next().value!);
    this.touch();
    this.publish(ServerEvents.PlayerLeft, { seat, userId: s.userId });
    return cashed;
  }

  // ------------------------------------------------------------ plumbing --

  private publish(type: ServerEventName, payload: unknown): void {
    this.sequence++;
    this.io.publish(this.id, this.envelope(type, payload, false));
  }

  private sendPrivate(userId: string, type: ServerEventName, payload: unknown): void {
    this.io.sendToUser(userId, this.envelope(type, payload, true));
  }

  sendSnapshot(userId: string): void {
    this.sendPrivate(userId, ServerEvents.TableSnapshot, this.snapshotFor(userId));
  }

  private envelope(type: ServerEventName, payload: unknown, isPrivate: boolean): GameEvent {
    return {
      eventId: randomUUID(),
      tableId: this.id,
      handId: this.hand?.handId,
      sequence: this.sequence,
      ...(isPrivate ? { private: true } : {}),
      serverTimestamp: Date.now(),
      type,
      payload,
    };
  }

  private rememberAction(id: string): void {
    this.seenActions.add(id);
    if (this.seenActions.size > MAX_SEEN_ACTIONS) {
      const first = this.seenActions.values().next().value;
      if (first) this.seenActions.delete(first);
    }
  }

  private handLive(): boolean {
    return !!this.hand && ['PREFLOP', 'FLOP', 'TURN', 'RIVER', 'SHOWDOWN'].includes(this.status);
  }

  private bump(): void {
    this.version++;
  }

  private touch(): void {
    this.lastActivity = Date.now();
    this.io.changed?.(this.id);
  }

  private touchQuiet(): void {
    this.lastActivity = Date.now();
  }

  private decoration(userId: string): PlayerDecoration {
    const d = this.io.decorate?.(userId);
    if (!d) return {};
    const out: PlayerDecoration = {};
    if (d.frame) out.frame = d.frame;
    if (d.cardBack) out.cardBack = d.cardBack;
    if (d.chipSkin) out.chipSkin = d.chipSkin;
    if (d.level !== undefined) out.level = d.level;
    if (d.vip !== undefined) out.vip = d.vip;
    return out;
  }

  private assertOpen(): void {
    if (this.closed) throw new TableError('TABLE_CLOSED');
  }

  private clearTurnTimers(): void {
    if (this.turnTimer) clearTimeout(this.turnTimer);
    if (this.botTimer) clearTimeout(this.botTimer);
    this.turnTimer = this.botTimer = null;
  }

  private clearTimers(): void {
    this.clearTurnTimers();
    if (this.loopTimer) clearTimeout(this.loopTimer);
    this.loopTimer = null;
  }

  /** For tests and diagnostics. */
  debugLegal(seat: number): LegalActions | null {
    return this.hand?.legalActions(seat) ?? null;
  }
}
