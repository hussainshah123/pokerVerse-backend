import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Subject } from 'rxjs';
import {
  ExtraServerEvents,
  type BlindLevel,
  type TournamentPlacement,
  type TournamentPlayersResponse,
  type TournamentResults,
  type TournamentSeatPayload,
  type TournamentStandings,
  type TournamentStatus,
  type TournamentType,
  type TournamentView,
} from '../../contracts/progression.contracts.js';
import { isMaintenanceActive } from '../app-config/app-config.service.js';
import { ProgressionService } from '../progression/progression.service.js';
import { NotificationBus } from '../realtime/notification-bus.js';
import type { Table } from '../tables/table.js';
import { TablesService, type FinishedHand } from '../tables/tables.service.js';
import { UsersRepository, type User } from '../users/users.repository.js';
import { WalletService } from '../wallet/wallet.service.js';
import {
  payoutPercents,
  prizeAmounts,
  SCHEDULE,
  seatingPlan,
  SIT_AND_GOS,
  STRUCTURES,
  type ScheduledTemplate,
} from './tournament.config.js';

const MIN = 60_000;
const STANDINGS_THROTTLE_MS = 5_000;
const STARTING_SOON_MS = 5 * MIN;
const KEEP_FINISHED_MS = 24 * 60 * MIN;

interface Entrant {
  userId: string;
  username: string;
  avatar: string;
  entries: number;
  status: 'REGISTERED' | 'PLAYING' | 'ELIMINATED';
  place: number | null;
  prize: number;
  tableId: string | null;
}

export interface Tournament {
  id: string;
  type: TournamentType;
  templateId: string;
  name: string;
  status: TournamentStatus;
  buyIn: number;
  guarantee: number;
  startingStack: number;
  maxPlayers: number;
  minPlayers: number;
  tableSize: 6 | 9;
  structure: BlindLevel[];
  lateRegLevels: number;
  reEntry: boolean;
  levelMode: 'TIME' | 'HANDS';
  handsPerLevel: number | null;
  registrationOpensAt: number | null;
  startsAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  /** 0-based, -1 before the start. */
  levelIdx: number;
  levelEndsAt: number | null;
  handsThisLevel: number;
  entrants: Map<string, Entrant>;
  entries: number;
  tables: Set<string>;
  placements: TournamentPlacement[];
  startingSoonSent: boolean;
  standingsDirty: boolean;
  lastStandingsAt: number;
}

export interface TournamentEvent {
  type: 'REGISTRATION_OPEN' | 'STARTING_SOON' | 'STARTED' | 'SEATED' | 'ELIMINATED' | 'FINISHED';
  tournamentId: string;
  name: string;
  userIds: string[];
  data: Record<string, unknown>;
}

/**
 * Sit & Go and scheduled multi-table tournaments on the Table runtime
 * (TOURNAMENT kind: fixed starting stacks, no wallet buy-in/cash-out).
 *
 * Lifecycle: UPCOMING → REGISTRATION → LATE_REGISTRATION → RUNNING →
 * FINAL_TABLE → COMPLETED, or CANCELLED (+ refunds) below min players.
 * Entry fees and prizes are virtual chips through the wallet with
 * idempotency keys; prizes `tourney:<id>:<user>`.
 */
@Injectable()
export class TournamentsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(TournamentsService.name);
  private readonly all = new Map<string, Tournament>();
  private readonly byTable = new Map<string, string>();
  private timer: NodeJS.Timeout | null = null;
  /** Lifecycle stream for notifications. */
  readonly events = new Subject<TournamentEvent>();
  clock: () => number = () => Date.now();
  random: () => number = Math.random;
  /** Off in unit tests that drive time themselves. */
  autoSchedule = true;

  constructor(
    private readonly tables: TablesService,
    private readonly wallet: WalletService,
    private readonly users: UsersRepository,
    private readonly progression: ProgressionService,
    @Optional() private readonly bus?: NotificationBus,
  ) {}

  /** Lifecycle → player notifications (inbox + push; tournaments push even while online). */
  private wireNotifications(): void {
    const bus = this.bus;
    if (!bus) return;
    const MAP = {
      REGISTRATION_OPEN: ['TOURNAMENT_REGISTRATION_OPEN', 'Registration open'],
      STARTING_SOON: ['TOURNAMENT_STARTING', 'Starting in 5 minutes'],
      STARTED: ['TOURNAMENT_SEATED', 'Your tournament has started'],
      SEATED: ['TOURNAMENT_SEATED', 'Take your seat'],
      ELIMINATED: ['TOURNAMENT_ELIMINATED', 'Tournament result'],
      FINISHED: ['TOURNAMENT_FINISHED', 'Tournament finished'],
    } as const;
    this.events.subscribe((e) => {
      if (e.type === 'STARTED') return; // SEATED carries the table
      const [type, title] = MAP[e.type];
      const body =
        e.type === 'ELIMINATED'
          ? `${e.name}: you finished #${String(e.data.place)}${Number(e.data.prize) > 0 ? ` and won ${Number(e.data.prize).toLocaleString('en-US')} chips` : ''}`
          : `${e.name}`;
      const data: Record<string, string> = { tournamentId: e.tournamentId };
      for (const [k, v] of Object.entries(e.data)) if (typeof v === 'string' || typeof v === 'number') data[k] = String(v);
      for (const userId of e.userIds) bus.notify(userId, { type, category: 'TOURNAMENTS', title, body, data });
    });
  }

  /** Account deleted: unregister (refund) or forfeit. */
  forgetUser(userId: string): void {
    for (const t of this.all.values()) {
      const e = t.entrants.get(userId);
      if (!e) continue;
      if (e.status === 'REGISTERED' && (t.status === 'REGISTRATION' || t.status === 'UPCOMING')) {
        this.refund(t, e);
        t.entrants.delete(userId);
        t.entries--;
      } else if (e.status === 'PLAYING') {
        const table = e.tableId ? this.tables.find(e.tableId) : undefined;
        table?.leave(userId); // forfeit, detected by afterChange
      }
    }
  }

  onModuleInit(): void {
    this.wireNotifications();
    this.users.deletions?.subscribe((userId) => this.forgetUser(userId));
    this.tables.onHandFinished((hand) => this.onHand(hand));
    this.tables.changes.subscribe((tableId) => {
      const t = this.byTable.has(tableId) ? this.all.get(this.byTable.get(tableId)!) : undefined;
      if (t && this.isLive(t)) queueMicrotask(() => this.afterChange(t));
    });
    if (this.autoSchedule) {
      this.ensureSchedule(this.clock());
      this.timer = setInterval(() => this.tick(), 1_000);
      this.timer.unref();
    }
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  // ------------------------------------------------------------ creation --

  private base(over: Partial<Tournament> & Pick<Tournament, 'type' | 'templateId' | 'name' | 'buyIn' | 'startingStack' | 'maxPlayers' | 'minPlayers' | 'tableSize' | 'structure'>): Tournament {
    return {
      id: randomUUID(),
      status: 'REGISTRATION',
      guarantee: 0,
      lateRegLevels: 0,
      reEntry: false,
      levelMode: 'TIME',
      handsPerLevel: null,
      registrationOpensAt: null,
      startsAt: null,
      startedAt: null,
      finishedAt: null,
      levelIdx: -1,
      levelEndsAt: null,
      handsThisLevel: 0,
      entrants: new Map(),
      entries: 0,
      tables: new Set(),
      placements: [],
      startingSoonSent: false,
      standingsDirty: false,
      lastStandingsAt: 0,
      ...over,
    };
  }

  createScheduled(tpl: ScheduledTemplate, startsAt: number, now = this.clock()): Tournament {
    const t = this.base({
      type: 'SCHEDULED',
      templateId: tpl.templateId,
      name: tpl.name,
      buyIn: tpl.buyIn,
      guarantee: tpl.guarantee,
      startingStack: tpl.startingStack,
      maxPlayers: tpl.maxPlayers,
      minPlayers: tpl.minPlayers,
      tableSize: tpl.tableSize,
      structure: tpl.structure,
      lateRegLevels: tpl.lateRegLevels,
      reEntry: tpl.reEntry,
      startsAt,
      registrationOpensAt: startsAt - tpl.registrationOpensMinutes * MIN,
    });
    t.status = now >= t.registrationOpensAt! ? 'REGISTRATION' : 'UPCOMING';
    this.all.set(t.id, t);
    return t;
  }

  createSitAndGo(templateId: string): Tournament {
    const tpl = SIT_AND_GOS.find((s) => s.templateId === templateId);
    if (!tpl) throw new NotFoundException('Unknown Sit & Go');
    const t = this.base({
      type: 'SIT_AND_GO',
      templateId,
      name: tpl.name,
      buyIn: tpl.buyIn,
      startingStack: tpl.startingStack,
      maxPlayers: tpl.players,
      minPlayers: tpl.players,
      tableSize: tpl.players,
      structure: STRUCTURES.SNG,
      levelMode: 'HANDS',
      handsPerLevel: tpl.handsPerLevel,
    });
    this.all.set(t.id, t);
    return t;
  }

  /** Keeps the next two occurrences of each scheduled template and one open Sit & Go per tier. */
  ensureSchedule(now: number): void {
    for (const tpl of SCHEDULE) {
      const starts: number[] = [];
      if (tpl.everyMinutes) {
        const step = tpl.everyMinutes * MIN;
        const first = Math.ceil((now + 1) / step) * step;
        starts.push(first, first + step);
      } else if (tpl.dailyAtUtcHour !== undefined) {
        const day = Math.floor(now / (24 * 60 * MIN)) * 24 * 60 * MIN;
        const today = day + tpl.dailyAtUtcHour * 60 * MIN;
        starts.push(today > now ? today : today + 24 * 60 * MIN);
      }
      for (const s of starts) {
        if (![...this.all.values()].some((t) => t.templateId === tpl.templateId && t.startsAt === s)) this.createScheduled(tpl, s, now);
      }
    }
    for (const sng of SIT_AND_GOS) {
      if (![...this.all.values()].some((t) => t.templateId === sng.templateId && t.status === 'REGISTRATION')) this.createSitAndGo(sng.templateId);
    }
    for (const [id, t] of this.all) {
      if ((t.status === 'COMPLETED' || t.status === 'CANCELLED') && now - (t.finishedAt ?? now) > KEEP_FINISHED_MS) this.all.delete(id);
    }
  }

  // -------------------------------------------------------------- admin --

  /** Tournaments an admin created (not the recurring schedule). */
  private readonly adminCreated = new Set<string>();

  isAdminCreated(id: string): boolean {
    return this.adminCreated.has(id);
  }

  allTournaments(): Tournament[] {
    return [...this.all.values()];
  }

  /** One-off scheduled tournament from the admin console. */
  adminCreate(input: {
    name: string;
    buyIn: number;
    startingStack: number;
    structure: BlindLevel[];
    startsAt: number;
    minPlayers: number;
    maxPlayers: number;
    guarantee: number;
    tableSize: 6 | 9;
    lateRegLevels: number;
    reEntry: boolean;
    registrationOpensMinutes: number;
  }, now = this.clock()): Tournament {
    const tpl: ScheduledTemplate = {
      templateId: `admin:${randomUUID()}`,
      name: input.name,
      buyIn: input.buyIn,
      guarantee: input.guarantee,
      startingStack: input.startingStack,
      maxPlayers: input.maxPlayers,
      minPlayers: input.minPlayers,
      tableSize: input.tableSize,
      structure: input.structure,
      lateRegLevels: input.lateRegLevels,
      reEntry: input.reEntry,
      registrationOpensMinutes: input.registrationOpensMinutes,
    };
    const t = this.createScheduled(tpl, input.startsAt, now);
    this.adminCreated.add(t.id);
    return t;
  }

  /**
   * Admin cancel in any state but COMPLETED/CANCELLED: tables close (tournament
   * chips are not wallet chips), every entry fee is refunded, players are told.
   */
  adminCancel(id: string, now = this.clock()): Tournament {
    const t = this.get(id);
    if (t.status === 'COMPLETED' || t.status === 'CANCELLED') throw new ConflictException({ statusCode: 409, message: 'Tournament already finished', code: 'TOURNAMENT_FINISHED' });
    for (const tableId of t.tables) {
      this.byTable.delete(tableId);
      this.tables.remove(tableId);
    }
    t.tables.clear();
    t.status = 'CANCELLED';
    t.finishedAt = now;
    for (const e of t.entrants.values()) {
      let refunded = 0;
      if (t.buyIn > 0) {
        for (let k = 1; k <= Math.max(1, e.entries); k++) {
          this.wallet.apply({ userId: e.userId, amount: t.buyIn, type: 'TOURNAMENT_REFUND', reference: `tournament:${t.id}`, idempotencyKey: `tournament:${t.id}:refund:${e.userId}:${k}` });
          refunded += t.buyIn;
        }
      }
      this.tables.notifyUser(e.userId, ExtraServerEvents.TournamentCancelled, { tournamentId: t.id, reason: 'CANCELLED_BY_STAFF', refunded });
    }
    return t;
  }

  // ------------------------------------------------------------ queries --

  get(id: string): Tournament {
    const t = this.all.get(id);
    if (!t) throw new NotFoundException('Tournament not found');
    return t;
  }

  private isLive(t: Tournament): boolean {
    return t.status === 'LATE_REGISTRATION' || t.status === 'RUNNING' || t.status === 'FINAL_TABLE';
  }

  private lateRegOpen(t: Tournament): boolean {
    return t.status === 'LATE_REGISTRATION' && t.levelIdx < t.lateRegLevels;
  }

  prizePool(t: Tournament): number {
    return Math.max(t.entries * t.buyIn, t.guarantee);
  }

  private alive(t: Tournament): Entrant[] {
    return [...t.entrants.values()].filter((e) => e.status === 'PLAYING');
  }

  list(viewerId: string, filter: { status?: TournamentStatus; type?: TournamentType } = {}): TournamentView[] {
    return [...this.all.values()]
      .filter((t) => (!filter.status || t.status === filter.status) && (!filter.type || t.type === filter.type))
      .sort((a, b) => (a.startsAt ?? 0) - (b.startsAt ?? 0) || a.buyIn - b.buyIn)
      .map((t) => this.view(t, viewerId));
  }

  mine(userId: string): TournamentView[] {
    return [...this.all.values()].filter((t) => t.entrants.has(userId)).map((t) => this.view(t, userId));
  }

  view(t: Tournament, viewerId: string): TournamentView {
    const me = t.entrants.get(viewerId);
    return {
      tournamentId: t.id,
      type: t.type,
      name: t.name,
      status: t.status,
      buyIn: t.buyIn,
      startingStack: t.startingStack,
      maxPlayers: t.maxPlayers,
      minPlayers: t.minPlayers,
      tableSize: t.tableSize,
      registered: t.entrants.size,
      entries: t.entries,
      playersRemaining: this.isLive(t) || t.status === 'COMPLETED' ? this.alive(t).length : t.entrants.size,
      prizePool: this.prizePool(t),
      guarantee: t.guarantee,
      payoutPercents: payoutPercents(Math.max(t.entries, t.type === 'SIT_AND_GO' ? t.maxPlayers : t.entries)),
      registrationOpensAt: t.registrationOpensAt,
      startsAt: t.startsAt,
      lateRegLevels: t.lateRegLevels,
      reEntry: t.reEntry,
      levelMode: t.levelMode,
      handsPerLevel: t.handsPerLevel,
      blindLevels: t.structure,
      currentLevel: t.levelIdx + 1,
      levelEndsAt: t.levelEndsAt,
      tableIds: [...t.tables],
      registeredByMe: !!me && me.status !== 'ELIMINATED',
      myTableId: me?.tableId ?? null,
      canRegister: this.canRegister(t, viewerId),
      placements: t.placements.slice().sort((a, b) => a.place - b.place),
      startedAt: t.startedAt,
      finishedAt: t.finishedAt,
    };
  }

  private canRegister(t: Tournament, userId: string): boolean {
    const me = t.entrants.get(userId);
    const open = t.status === 'REGISTRATION' || this.lateRegOpen(t);
    if (!open || t.entries >= t.maxPlayers) return false;
    if (!me) return true;
    return me.status === 'ELIMINATED' && t.reEntry && this.lateRegOpen(t);
  }

  players(id: string): TournamentPlayersResponse {
    const t = this.get(id);
    return { items: [...t.entrants.values()].map((e) => ({ userId: e.userId, username: e.username, avatar: e.avatar, status: e.status, place: e.place })) };
  }

  standings(id: string): TournamentStandings {
    const t = this.get(id);
    const chips: { userId: string; username: string; stack: number; tableId: string }[] = [];
    for (const tid of t.tables) {
      const table = this.tables.find(tid);
      for (const p of table?.playersWithChips() ?? []) chips.push({ userId: p.userId, username: t.entrants.get(p.userId)?.username ?? '', stack: p.stack, tableId: tid });
    }
    chips.sort((a, b) => b.stack - a.stack);
    const lvl = t.levelIdx >= 0 ? t.structure[Math.min(t.levelIdx, t.structure.length - 1)] : null;
    return {
      tournamentId: t.id,
      status: t.status,
      playersRemaining: this.alive(t).length,
      totalEntrants: t.entries,
      averageStack: chips.length ? Math.round(chips.reduce((s, c) => s + c.stack, 0) / chips.length) : 0,
      currentLevel: lvl,
      levelEndsAt: t.levelEndsAt,
      chipCounts: chips.map((c, i) => ({ rank: i + 1, ...c })),
      eliminated: t.placements.slice().sort((a, b) => a.place - b.place),
    };
  }

  results(id: string): TournamentResults {
    const t = this.get(id);
    return {
      tournamentId: t.id,
      name: t.name,
      status: t.status,
      entries: t.entries,
      prizePool: this.prizePool(t),
      placements: t.placements.slice().sort((a, b) => a.place - b.place),
      finishedAt: t.finishedAt,
    };
  }

  // ------------------------------------------------------------ registration --

  register(user: User, id: string, now = this.clock()): TournamentView {
    if (isMaintenanceActive(now)) throw new ServiceUnavailableException({ statusCode: 503, error: 'Service Unavailable', code: 'MAINTENANCE', message: 'Maintenance in progress' });
    const t = this.get(id);
    if (!this.canRegister(t, user.id)) {
      const me = t.entrants.get(user.id);
      if (me && me.status !== 'ELIMINATED') throw new ConflictException('Already registered');
      throw new BadRequestException({ statusCode: 400, error: 'Bad Request', code: 'REGISTRATION_CLOSED', message: 'Registration is closed or full' });
    }
    const prev = t.entrants.get(user.id);
    const entryNo = (prev?.entries ?? 0) + 1;
    if (t.buyIn > 0) {
      // Throws 400 { code: 'INSUFFICIENT_CHIPS' } when the wallet can't cover it.
      this.wallet.apply({ userId: user.id, amount: -t.buyIn, type: 'TOURNAMENT_ENTRY', reference: `tournament:${t.id}`, idempotencyKey: `tournament:${t.id}:entry:${user.id}:${entryNo}` });
    }
    const e: Entrant = prev ?? { userId: user.id, username: user.username, avatar: user.avatar, entries: 0, status: 'REGISTERED', place: null, prize: 0, tableId: null };
    e.entries = entryNo;
    e.status = 'REGISTERED';
    e.place = null;
    t.entrants.set(user.id, e);
    t.entries++;
    if (prev) t.placements = t.placements.filter((p) => p.userId !== user.id); // re-entry
    if (this.isLive(t)) this.seatLate(t, e);
    else if (t.type === 'SIT_AND_GO' && t.entrants.size >= t.maxPlayers) {
      this.start(t, now);
      this.ensureSchedule(now); // open the next Sit & Go of this tier
    }
    t.standingsDirty = true;
    return this.view(t, user.id);
  }

  unregister(user: User, id: string): TournamentView {
    const t = this.get(id);
    const e = t.entrants.get(user.id);
    if (!e || e.status !== 'REGISTERED') throw new NotFoundException('Not registered');
    if (t.status !== 'REGISTRATION' && t.status !== 'UPCOMING') throw new BadRequestException('The tournament has started');
    this.refund(t, e);
    t.entrants.delete(user.id);
    t.entries--;
    return this.view(t, user.id);
  }

  private refund(t: Tournament, e: Entrant): number {
    if (t.buyIn <= 0) return 0;
    this.wallet.apply({ userId: e.userId, amount: t.buyIn, type: 'TOURNAMENT_REFUND', reference: `tournament:${t.id}`, idempotencyKey: `tournament:${t.id}:refund:${e.userId}:${e.entries}` });
    return t.buyIn;
  }

  // ------------------------------------------------------------ lifecycle --

  /** Runs every second (tests call it with a fake clock). */
  tick(now = this.clock()): void {
    if (this.autoSchedule) this.ensureSchedule(now);
    for (const t of this.all.values()) {
      if (t.status === 'UPCOMING' && t.registrationOpensAt !== null && now >= t.registrationOpensAt) {
        t.status = 'REGISTRATION';
        this.events.next({ type: 'REGISTRATION_OPEN', tournamentId: t.id, name: t.name, userIds: [], data: { startsAt: t.startsAt } });
      }
      if (t.type === 'SCHEDULED' && t.status === 'REGISTRATION' && t.startsAt !== null) {
        if (!t.startingSoonSent && t.startsAt - now <= STARTING_SOON_MS) {
          t.startingSoonSent = true;
          this.events.next({ type: 'STARTING_SOON', tournamentId: t.id, name: t.name, userIds: [...t.entrants.keys()], data: { startsAt: t.startsAt } });
        }
        if (now >= t.startsAt) {
          if (t.entrants.size < t.minPlayers) this.cancel(t, now);
          else this.start(t, now);
        }
      }
      if (!this.isLive(t)) continue;
      if (t.levelMode === 'TIME' && t.levelEndsAt !== null && now >= t.levelEndsAt) this.nextLevel(t, now);
      this.balance(t);
      if (t.standingsDirty && now - t.lastStandingsAt >= STANDINGS_THROTTLE_MS) this.pushStandings(t, now);
    }
  }

  cancel(t: Tournament, now = this.clock()): void {
    t.status = 'CANCELLED';
    t.finishedAt = now;
    for (const e of t.entrants.values()) {
      const refunded = this.refund(t, e);
      this.tables.notifyUser(e.userId, ExtraServerEvents.TournamentCancelled, { tournamentId: t.id, reason: 'NOT_ENOUGH_PLAYERS', refunded });
    }
  }

  start(t: Tournament, now = this.clock()): void {
    const players = [...t.entrants.values()];
    // Random seating: shuffle, then deal into tables of near-equal size.
    for (let i = players.length - 1; i > 0; i--) {
      const j = Math.floor(this.random() * (i + 1));
      [players[i], players[j]] = [players[j], players[i]];
    }
    t.startedAt = now;
    t.levelIdx = 0;
    t.handsThisLevel = 0;
    t.status = t.lateRegLevels > 0 && t.type === 'SCHEDULED' ? 'LATE_REGISTRATION' : 'RUNNING';
    t.levelEndsAt = t.levelMode === 'TIME' ? now + t.structure[0].minutes * MIN : null;
    const plan = seatingPlan(players, t.tableSize);
    plan.forEach((group, i) => {
      const table = this.newTable(t, i + 1);
      for (const e of group) this.seat(t, table, e, 'START');
    });
    if (plan.length === 1 && t.status === 'RUNNING' && t.type === 'SCHEDULED') t.status = 'FINAL_TABLE';
    for (const e of players) this.tables.notifyUser(e.userId, ExtraServerEvents.TournamentStarted, { tournamentId: t.id, tableId: e.tableId });
    this.events.next({ type: 'STARTED', tournamentId: t.id, name: t.name, userIds: players.map((p) => p.userId), data: { tables: t.tables.size } });
    this.emitLevel(t);
    t.standingsDirty = true;
  }

  private newTable(t: Tournament, n: number): Table {
    const lvl = t.structure[Math.max(0, t.levelIdx)];
    const table = this.tables.create({
      name: `${t.name} · Table ${n}`,
      kind: 'TOURNAMENT',
      maxSeats: t.tableSize,
      smallBlind: lvl.smallBlind,
      bigBlind: lvl.bigBlind,
      ante: lvl.ante,
      minBuyIn: t.startingStack,
      maxBuyIn: t.startingStack,
      startingStack: t.startingStack,
    });
    t.tables.add(table.id);
    this.byTable.set(table.id, t.id);
    return table;
  }

  private seat(t: Tournament, table: Table, e: Entrant, reason: TournamentSeatPayload['reason'], stack?: number): void {
    const u = { userId: e.userId, username: e.username, avatar: e.avatar };
    const seat = stack === undefined ? table.join(u, undefined, `tournament:${t.id}:${e.entries}`) : table.seatWithStack(u, stack, this.random);
    e.status = 'PLAYING';
    e.tableId = table.id;
    const payload: TournamentSeatPayload = { tournamentId: t.id, tableId: table.id, seat, reason };
    this.tables.notifyUser(e.userId, ExtraServerEvents.TournamentSeat, payload);
    this.events.next({ type: 'SEATED', tournamentId: t.id, name: t.name, userIds: [e.userId], data: { tableId: table.id, seat, reason } });
  }

  private seatLate(t: Tournament, e: Entrant): void {
    const open = [...t.tables].map((id) => this.tables.find(id)!).filter((x) => x && x.seatedCount() < t.tableSize);
    open.sort((a, b) => a.seatedCount() - b.seatedCount());
    const table = open[0] ?? this.newTable(t, t.tables.size + 1);
    this.seat(t, table, e, 'LATE_REGISTRATION', t.startingStack);
    if (t.status === 'FINAL_TABLE' && t.tables.size > 1) t.status = 'LATE_REGISTRATION';
  }

  private nextLevel(t: Tournament, now: number): void {
    if (t.levelIdx >= t.structure.length - 1) {
      t.levelEndsAt = t.levelMode === 'TIME' ? now + t.structure[t.levelIdx].minutes * MIN : null;
      return;
    }
    const wasBreak = !!t.structure[t.levelIdx].isBreak;
    t.levelIdx++;
    t.handsThisLevel = 0;
    const lvl = t.structure[t.levelIdx];
    t.levelEndsAt = t.levelMode === 'TIME' ? now + lvl.minutes * MIN : null;
    for (const id of t.tables) {
      const table = this.tables.find(id);
      if (!table) continue;
      // Applies from the next hand on every table.
      table.setBlinds(lvl.smallBlind, lvl.bigBlind, lvl.ante);
      if (lvl.isBreak) table.setPaused(true);
      else if (wasBreak) table.setPaused(false);
    }
    if (t.status === 'LATE_REGISTRATION' && !this.lateRegOpen(t)) t.status = t.tables.size === 1 ? 'FINAL_TABLE' : 'RUNNING';
    this.emitLevel(t);
  }

  private emitLevel(t: Tournament): void {
    const lvl = t.structure[t.levelIdx];
    const payload = { tournamentId: t.id, level: lvl.level, smallBlind: lvl.smallBlind, bigBlind: lvl.bigBlind, ante: lvl.ante, isBreak: !!lvl.isBreak, endsAt: t.levelEndsAt };
    for (const e of t.entrants.values()) this.tables.notifyUser(e.userId, ExtraServerEvents.TournamentLevel, payload);
  }

  private pushStandings(t: Tournament, now: number): void {
    t.standingsDirty = false;
    t.lastStandingsAt = now;
    const s = this.standings(t.id);
    for (const e of t.entrants.values()) this.tables.notifyUser(e.userId, ExtraServerEvents.TournamentStandings, s);
  }

  // ------------------------------------------------------------ hands & eliminations --

  onHand(hand: FinishedHand): void {
    const tid = this.byTable.get(hand.tableId);
    const t = tid ? this.all.get(tid) : undefined;
    if (!t || !this.isLive(t)) return;
    const now = this.clock();
    if (t.levelMode === 'HANDS' && t.handsPerLevel) {
      t.handsThisLevel++;
      if (t.handsThisLevel >= t.handsPerLevel) this.nextLevel(t, now);
    }
    // Several busts in one hand: the bigger starting stack finishes higher (standard rule).
    const busted = hand.summary.participants
      .filter((p) => p.endStack === 0 && t.entrants.get(p.userId)?.status === 'PLAYING')
      .sort((a, b) => b.startStack - a.startStack)
      .map((p) => p.userId);
    if (busted.length) this.eliminate(t, busted, now);
    t.standingsDirty = true;
    queueMicrotask(() => this.afterChange(t));
  }

  /** `userIds` in finishing order, best first. */
  eliminate(t: Tournament, userIds: string[], now = this.clock()): void {
    let place = this.alive(t).length - userIds.length + 1;
    const prizes = prizeAmounts(this.prizePool(t), t.entries);
    for (const userId of userIds) {
      const e = t.entrants.get(userId)!;
      e.status = 'ELIMINATED';
      e.place = place;
      e.tableId = null;
      e.prize = this.pay(t, e, prizes[place - 1] ?? 0);
      t.placements.push({ place, userId, username: e.username, prize: e.prize });
      this.progression.recordTournamentResult(userId, place);
      this.progression.addXp(userId, place <= 3 ? 100 : 25, 'TOURNAMENT');
      const payload = { tournamentId: t.id, userId, place, prize: e.prize };
      for (const x of t.entrants.values()) this.tables.notifyUser(x.userId, ExtraServerEvents.TournamentEliminated, payload);
      this.events.next({ type: 'ELIMINATED', tournamentId: t.id, name: t.name, userIds: [userId], data: { place, prize: e.prize } });
      place++;
    }
    if (now) t.standingsDirty = true;
  }

  private pay(t: Tournament, e: Entrant, amount: number): number {
    if (amount <= 0) return 0;
    this.wallet.apply({ userId: e.userId, amount, type: 'TOURNAMENT_PRIZE', reference: `tournament:${t.id}:place:${e.place}`, idempotencyKey: `tourney:${t.id}:${e.userId}` });
    return amount;
  }

  /** After a hand or a seat change: forfeits, the winner, balancing. */
  afterChange(t: Tournament): void {
    if (!this.isLive(t)) return;
    // Players who left their seat (table:leave) forfeit.
    const seated = new Set<string>();
    for (const id of t.tables) for (const u of this.tables.find(id)?.seatedUserIds() ?? []) seated.add(u);
    const gone = this.alive(t).filter((e) => !seated.has(e.userId)).map((e) => e.userId);
    if (gone.length) this.eliminate(t, gone);
    const alive = this.alive(t);
    if (alive.length <= 1 && !this.lateRegOpen(t)) {
      this.finish(t);
      return;
    }
    this.balance(t);
  }

  finish(t: Tournament, now = this.clock()): void {
    const winner = this.alive(t)[0];
    if (winner) {
      const prizes = prizeAmounts(this.prizePool(t), t.entries);
      winner.status = 'ELIMINATED';
      winner.place = 1;
      winner.tableId = null;
      winner.prize = this.pay(t, winner, prizes[0]);
      t.placements.push({ place: 1, userId: winner.userId, username: winner.username, prize: winner.prize });
      this.progression.recordTournamentResult(winner.userId, 1);
      this.progression.addXp(winner.userId, 200, 'TOURNAMENT');
    }
    t.status = 'COMPLETED';
    t.finishedAt = now;
    t.levelEndsAt = null;
    for (const id of t.tables) {
      this.byTable.delete(id);
      this.tables.remove(id);
    }
    t.tables.clear();
    const placements = t.placements.slice().sort((a, b) => a.place - b.place);
    for (const e of t.entrants.values()) this.tables.notifyUser(e.userId, ExtraServerEvents.TournamentFinished, { tournamentId: t.id, placements });
    this.events.next({ type: 'FINISHED', tournamentId: t.id, name: t.name, userIds: [...t.entrants.keys()], data: { placements } });
  }

  /**
   * Between hands: break a table when the others can absorb its players,
   * otherwise move players from the biggest to the smallest table until
   * sizes differ by at most one. Tables mid-hand are left for the next pass.
   */
  balance(t: Tournament): void {
    for (let guard = 0; guard < 50; guard++) {
      const live = [...t.tables].map((id) => this.tables.find(id)).filter((x): x is Table => !!x);
      if (live.length <= 1) break;
      const count = (x: Table) => x.seatedUserIds().length;
      live.sort((a, b) => count(a) - count(b));
      const total = live.reduce((s, x) => s + count(x), 0);
      if (total <= (live.length - 1) * t.tableSize) {
        const source = live[0];
        if (source.handInProgress()) break;
        const finalTable = live.length - 1 === 1;
        for (const uid of source.seatedUserIds()) {
          const target = live.slice(1).filter((x) => count(x) < t.tableSize).sort((a, b) => count(a) - count(b))[0];
          const moved = source.extractPlayer(uid);
          if (!moved || !target) break;
          this.seat(t, target, t.entrants.get(uid)!, finalTable ? 'FINAL_TABLE' : 'TABLE_BROKEN', moved.stack);
        }
        if (source.seatedCount() === 0) {
          t.tables.delete(source.id);
          this.byTable.delete(source.id);
          this.tables.remove(source.id);
        }
        if (t.tables.size === 1 && t.status === 'RUNNING') t.status = 'FINAL_TABLE';
        continue;
      }
      const small = live[0];
      const big = live[live.length - 1];
      if (count(big) - count(small) <= 1 || big.handInProgress()) break;
      const uid = big.seatedUserIds().at(-1)!;
      const moved = big.extractPlayer(uid);
      if (!moved) break;
      this.seat(t, small, t.entrants.get(uid)!, 'BALANCE', moved.stack);
    }
  }
}
