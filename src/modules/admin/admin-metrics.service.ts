import { Injectable, type OnModuleInit } from '@nestjs/common';
import type {
  DailyPoint,
  DashboardResponse,
  EngagementResponse,
  FunnelResponse,
  PlatformMethodMatrix,
  PlatformSplitResponse,
  RetentionCohort,
  RetentionResponse,
  RevenueDay,
  RevenueResponse,
  SignupMethod,
  SignupPlatform,
} from '../../contracts/admin.contracts.js';
import { PurchasesService } from '../purchases/purchases.service.js';
import { ReportsService } from '../social/reports.service.js';
import { SupportService } from '../support/support.service.js';
import { PresenceService } from '../tables/presence.service.js';
import { TablesService, type FinishedHand } from '../tables/tables.service.js';
import { SuspensionsService } from '../users/suspensions.service.js';
import { dayKey, UserActivityService } from '../users/user-activity.service.js';
import { UsersRepository, type User } from '../users/users.repository.js';
import { TX_GROUPS, WalletService } from '../wallet/wallet.service.js';

const DAY = 86_400_000;
const PLATFORMS: SignupPlatform[] = ['ANDROID', 'IOS', 'WEB', 'UNKNOWN'];
const METHODS: SignupMethod[] = ['GUEST', 'EMAIL', 'GOOGLE', 'APPLE'];
const DAYS_KEPT = 90;

export function emptyMatrix(): PlatformMethodMatrix {
  return Object.fromEntries(PLATFORMS.map((p) => [p, Object.fromEntries(METHODS.map((m) => [m, 0]))])) as PlatformMethodMatrix;
}

/** Last `n` UTC day keys ending today, oldest first. */
export function lastDays(n: number, now: number): string[] {
  return Array.from({ length: n }, (_, i) => dayKey(now - (n - 1 - i) * DAY));
}

interface HandDay {
  hands: number;
  /** Human seats dealt in. */
  participations: number;
  players: Set<string>;
}

/**
 * Aggregates for the admin dashboard and analytics (spec §16, §21): built
 * from the in-memory stores (users, activity days, ledger, purchases) plus a
 * hand counter fed by finished hands since startup.
 */
@Injectable()
export class AdminMetricsService implements OnModuleInit {
  private readonly handDays = new Map<string, HandDay>();
  private readonly recentHands: number[] = [];
  private readonly played = new Set<string>();
  now: () => number = Date.now;

  constructor(
    private readonly users: UsersRepository,
    private readonly activity: UserActivityService,
    private readonly suspensions: SuspensionsService,
    private readonly wallet: WalletService,
    private readonly purchases: PurchasesService,
    private readonly tables: TablesService,
    private readonly presence: PresenceService,
    private readonly reports: ReportsService,
    private readonly support: SupportService,
  ) {}

  onModuleInit(): void {
    this.tables.onHandFinished((h) => this.onHand(h));
  }

  /** Exposed for tests. */
  onHand(hand: FinishedHand, at = this.now()): void {
    const humans = hand.result.deltas.filter((d) => !d.userId.startsWith('bot:')).map((d) => d.userId);
    if (!humans.length) return;
    const key = dayKey(at);
    let d = this.handDays.get(key);
    if (!d) {
      this.handDays.set(key, (d = { hands: 0, participations: 0, players: new Set() }));
      if (this.handDays.size > DAYS_KEPT) this.handDays.delete(this.handDays.keys().next().value!);
    }
    d.hands++;
    d.participations += humans.length;
    for (const u of humans) {
      d.players.add(u);
      this.played.add(u);
    }
    this.recentHands.push(at);
    while (this.recentHands.length && at - this.recentHands[0] > 3_600_000) this.recentHands.shift();
  }

  handsLastHour(now = this.now()): number {
    while (this.recentHands.length && now - this.recentHands[0] > 3_600_000) this.recentHands.shift();
    return this.recentHands.length;
  }

  // ---------------------------------------------------------- dashboard --

  dashboard(now = this.now()): DashboardResponse {
    const today = dayKey(now);
    const all = [...this.users.allUsers()].filter((u) => u.status !== 'DELETED');
    const signups = { today: emptyMatrix(), last7d: emptyMatrix(), last30d: emptyMatrix() };
    let guests = 0;
    let newToday = 0;
    let new7d = 0;
    let new30d = 0;
    const countries = { players: {} as Record<string, number>, online: {} as Record<string, number>, signups30d: {} as Record<string, number> };
    const bump = (m: Record<string, number>, k: string | null) => (m[k ?? 'ZZ'] = (m[k ?? 'ZZ'] ?? 0) + 1);
    for (const u of all) {
      if (u.isGuest) guests++;
      const where = u.country ?? this.activity.countryOf(u.id);
      bump(countries.players, where);
      if (this.presence.isOnline(u.id)) bump(countries.online, where);
      const created = u.createdAt.getTime();
      const src = this.activity.view(u, now);
      if (dayKey(created) === today) {
        newToday++;
        signups.today[src.signupPlatform][src.signupMethod]++;
      }
      if (now - created < 7 * DAY) {
        new7d++;
        signups.last7d[src.signupPlatform][src.signupMethod]++;
      }
      if (now - created < 30 * DAY) {
        new30d++;
        bump(countries.signups30d, src.signupCountry ?? where);
        signups.last30d[src.signupPlatform][src.signupMethod]++;
      }
    }
    let suspended = 0;
    let banned = 0;
    for (const u of all) {
      if (u.status !== 'SUSPENDED') continue;
      const rec = this.suspensions.active(u.id);
      if (rec?.until === null) banned++;
      else if (rec) suspended++;
    }

    const tables = this.tables.all();
    let seatedPlayers = 0;
    let spectators = 0;
    let chipsOnTables = 0;
    for (const t of tables) {
      seatedPlayers += t.humans();
      spectators += t.spectatorCount();
      if (t.config.kind === 'CASH' || t.config.kind === 'PRIVATE') chipsOnTables += t.humanChipsInPlay();
    }

    const purchases = this.purchases.allPurchases();
    const byProduct7d: Record<string, number> = {};
    let countToday = 0;
    let count7d = 0;
    let chipsToday = 0;
    let chips7d = 0;
    for (const p of purchases) {
      if (p.status !== 'FULFILLED') continue;
      if (dayKey(p.purchasedAt) === today) {
        countToday++;
        chipsToday += p.chips;
      }
      if (now - p.purchasedAt < 7 * DAY) {
        count7d++;
        chips7d += p.chips;
        byProduct7d[p.productId] = (byProduct7d[p.productId] ?? 0) + 1;
      }
    }
    const totals = this.wallet.totals();
    const days14 = lastDays(14, now);
    const signupsPerDay = new Map<string, number>();
    for (const u of all) {
      const k = dayKey(u.createdAt.getTime());
      signupsPerDay.set(k, (signupsPerDay.get(k) ?? 0) + 1);
    }
    const purchasesPerDay = new Map<string, number>();
    for (const p of purchases) {
      const k = dayKey(p.purchasedAt);
      purchasesPerDay.set(k, (purchasesPerDay.get(k) ?? 0) + 1);
    }
    const series = (f: (d: string) => number): DailyPoint[] => days14.map((date) => ({ date, value: f(date) }));

    return {
      generatedAt: now,
      players: { total: all.length, guests, newToday, new7d, new30d, suspended, banned },
      activity: {
        dau: this.activity.activeOn(today),
        wau: this.activity.activeInAny(lastDays(7, now)),
        mau: this.activity.activeInAny(lastDays(30, now)),
        onlineNow: this.presence.onlineCount(),
      },
      tables: {
        open: tables.length,
        active: tables.filter((t) => t.humans() > 0).length,
        seatedPlayers,
        spectators,
        handsLastHour: this.handsLastHour(now),
        handsPerMinute: this.tables.handsPerMinute(now),
      },
      purchases: {
        countToday,
        count7d,
        chipsToday,
        chips7d,
        byProduct7d,
        refunds7d: this.purchases.refundLog.filter((r) => now - r.at < 7 * DAY).length,
      },
      vip: { active: this.purchases.activeVipCount(now) },
      economy: {
        chipsInWallets: totals.totalBalance,
        chipsOnTables,
        chipsInCirculation: totals.totalBalance + chipsOnTables,
        chipDebt: totals.totalDebt,
        reconciliationMismatches: this.wallet.reconcile().length,
      },
      signups,
      countries,
      queues: {
        openReports: this.reports.list({ status: 'OPEN' }).length,
        openTickets: this.support.openTicketCount(),
        pendingAppeals: this.suspensions.allRecords().filter((r) => r.appeal?.status === 'PENDING').length,
      },
      series: {
        signups: series((d) => signupsPerDay.get(d) ?? 0),
        dau: series((d) => this.activity.activeOn(d)),
        purchases: series((d) => purchasesPerDay.get(d) ?? 0),
      },
    };
  }

  // ---------------------------------------------------------- analytics --

  /** D1/D7/D30 by signup day (activity days), last `days` cohorts. */
  retention(days: number, now = this.now()): RetentionResponse {
    const cohortDays = lastDays(days, now);
    const today = dayKey(now);
    const byDay = new Map<string, User[]>();
    for (const u of this.users.allUsers()) {
      const k = dayKey(u.createdAt.getTime());
      if (!cohortDays.includes(k)) continue;
      byDay.set(k, [...(byDay.get(k) ?? []), u]);
    }
    const plus = (day: string, n: number) => dayKey(Date.parse(`${day}T00:00:00Z`) + n * DAY);
    const rate = (members: User[], day: string, n: number): number | null => {
      const target = plus(day, n);
      if (target > today || !members.length) return null;
      return members.filter((u) => this.activity.daysOf(u.id).has(target)).length / members.length;
    };
    const cohorts: RetentionCohort[] = cohortDays.map((date) => {
      const members = byDay.get(date) ?? [];
      return { date, size: members.length, d1: rate(members, date, 1), d7: rate(members, date, 7), d30: rate(members, date, 30) };
    });
    const avg = (k: 'd1' | 'd7' | 'd30'): number | null => {
      const withData = cohorts.filter((c) => c[k] !== null && c.size > 0);
      const size = withData.reduce((s, c) => s + c.size, 0);
      return size ? withData.reduce((s, c) => s + c[k]! * c.size, 0) / size : null;
    };
    return { cohorts, average: { d1: avg('d1'), d7: avg('d7'), d30: avg('d30') } };
  }

  engagement(days: number, now = this.now()): EngagementResponse {
    const out = lastDays(days, now).map((date) => {
      const h = this.handDays.get(date);
      return {
        date,
        dau: this.activity.activeOn(date),
        hands: h?.hands ?? 0,
        avgHandsPerPlayer: h && h.players.size ? round2(h.participations / h.players.size) : 0,
        sessions: this.activity.sessionsOn(date),
      };
    });
    const withPlayers = out.filter((d) => d.avgHandsPerPlayer > 0);
    return {
      days: out,
      totals: {
        hands: out.reduce((s, d) => s + d.hands, 0),
        sessions: out.reduce((s, d) => s + d.sessions, 0),
        avgHandsPerPlayerPerDay: withPlayers.length ? round2(withPlayers.reduce((s, d) => s + d.avgHandsPerPlayer, 0) / withPlayers.length) : 0,
      },
    };
  }

  revenue(days: number, now = this.now()): RevenueResponse {
    const keys = lastDays(days, now);
    const map = new Map<string, RevenueDay>(keys.map((date) => [date, { date, purchases: 0, purchasedChips: 0, refunds: 0, byProduct: {}, chipsGranted: 0 }]));
    for (const p of this.purchases.allPurchases()) {
      const d = map.get(dayKey(p.purchasedAt));
      if (!d) continue;
      d.purchases++;
      d.purchasedChips += p.chips;
      d.byProduct[p.productId] = (d.byProduct[p.productId] ?? 0) + 1;
    }
    for (const r of this.purchases.refundLog) {
      const d = map.get(dayKey(r.at));
      if (d) d.refunds++;
    }
    const from = Date.parse(`${keys[0]}T00:00:00Z`);
    for (const tx of this.wallet.feed({ types: TX_GROUPS.REWARD, from })) {
      const d = map.get(dayKey(tx.createdAt));
      if (d && tx.amount > 0) d.chipsGranted += tx.amount;
    }
    const daysOut = [...map.values()];
    const byProduct: Record<string, number> = {};
    for (const d of daysOut) for (const [k, v] of Object.entries(d.byProduct)) byProduct[k] = (byProduct[k] ?? 0) + v;
    return {
      days: daysOut,
      totals: {
        purchases: daysOut.reduce((s, d) => s + d.purchases, 0),
        purchasedChips: daysOut.reduce((s, d) => s + d.purchasedChips, 0),
        refunds: daysOut.reduce((s, d) => s + d.refunds, 0),
        chipsGranted: daysOut.reduce((s, d) => s + d.chipsGranted, 0),
        byProduct,
      },
    };
  }

  funnel(): FunnelResponse {
    const ids = [...this.users.allUsers()].filter((u) => u.status !== 'DELETED').map((u) => u.id);
    const buyers = new Set(this.purchases.allPurchases().map((p) => p.userId));
    const hand = ids.filter((id) => this.played.has(id) || this.tables.handsOf(id).length > 0);
    const handSet = new Set(hand);
    const purchase = ids.filter((id) => buyers.has(id));
    const purchaseAfterHand = purchase.filter((id) => handSet.has(id));
    const frac = (a: number, b: number) => (b ? round4(a / b) : 0);
    return {
      signups: ids.length,
      playedFirstHand: hand.length,
      madeFirstPurchase: purchase.length,
      signupToHand: frac(hand.length, ids.length),
      handToPurchase: frac(purchaseAfterHand.length, hand.length),
      signupToPurchase: frac(purchase.length, ids.length),
    };
  }

  platforms(now = this.now()): PlatformSplitResponse {
    const signups = emptyMatrix();
    const active30d: Record<SignupPlatform, number> = { ANDROID: 0, IOS: 0, WEB: 0, UNKNOWN: 0 };
    const versions = new Map<string, { platform: SignupPlatform; version: string; players: number }>();
    for (const u of this.users.allUsers()) {
      if (u.status === 'DELETED') continue;
      const v = this.activity.view(u, now);
      signups[v.signupPlatform][v.signupMethod]++;
      if (v.lastSeenAt !== null && now - v.lastSeenAt < 30 * DAY) {
        const platform = v.lastLoginPlatform ?? 'UNKNOWN';
        active30d[platform]++;
        const version = v.lastLoginAppVersion ?? 'unknown';
        const key = `${platform}:${version}`;
        const row = versions.get(key) ?? { platform, version, players: 0 };
        row.players++;
        versions.set(key, row);
      }
    }
    return { signups, active30d, appVersions: [...versions.values()].sort((a, b) => b.players - a.players) };
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}
