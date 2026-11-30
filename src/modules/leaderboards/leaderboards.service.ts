import { Injectable, type OnModuleInit } from '@nestjs/common';
import type {
  LeaderboardBoard,
  LeaderboardEntry,
  LeaderboardPeriod,
  LeaderboardResponse,
} from '../../contracts/progression.contracts.js';
import { weeklyKey } from '../missions/missions.catalog.js';
import { PrivacyHooks } from '../progression/privacy-hooks.js';
import { ProgressionService } from '../progression/progression.service.js';
import { factsFor, type UserHandFacts } from '../tables/hand-facts.js';
import { TablesService } from '../tables/tables.service.js';
import { UsersRepository } from '../users/users.repository.js';

export const SNAPSHOT_TTL_MS = 60_000;
export const TOP_N = 100;
const KEEP_PERIOD_KEYS = 10;

type Counter = Map<string, number>;

export function periodKey(period: LeaderboardPeriod, now: number): string {
  if (period === 'DAILY') return new Date(now).toISOString().slice(0, 10);
  if (period === 'WEEKLY') return weeklyKey(now).slice(1);
  return 'all';
}

/**
 * Daily / weekly / all-time boards: net chips won (cash + private only),
 * hands won (not practice), and level. Snapshots are rebuilt at most once a
 * minute per board; players hidden by the privacy hook are left out.
 */
@Injectable()
export class LeaderboardsService implements OnModuleInit {
  /** `${board}:${periodKey}` -> userId -> value */
  private readonly counters = new Map<string, Counter>();
  private readonly snapshots = new Map<string, { generatedAt: number; periodKey: string; rows: LeaderboardEntry[] }>();
  clock: () => number = () => Date.now();

  constructor(
    private readonly tables: TablesService,
    private readonly users: UsersRepository,
    private readonly progression: ProgressionService,
    private readonly privacy: PrivacyHooks,
  ) {}

  onModuleInit(): void {
    this.tables.onHandFinished((hand) => {
      for (const f of factsFor(hand)) this.onHand(f);
    });
    this.users.deletions?.subscribe((userId) => this.forgetUser(userId));
  }

  /** Account deleted: drop their rows and cached snapshots. */
  forgetUser(userId: string): void {
    for (const c of this.counters.values()) c.delete(userId);
    this.snapshots.clear();
  }

  private bump(board: LeaderboardBoard, key: string, userId: string, by: number): void {
    const k = `${board}:${key}`;
    let c = this.counters.get(k);
    if (!c) {
      this.counters.set(k, (c = new Map()));
      // Forget old daily/weekly periods.
      const same = [...this.counters.keys()].filter((x) => x.startsWith(`${board}:`) && x !== `${board}:all`);
      while (same.length > KEEP_PERIOD_KEYS * 2) this.counters.delete(same.shift()!);
    }
    c.set(userId, (c.get(userId) ?? 0) + by);
  }

  onHand(f: UserHandFacts): void {
    if (f.isPractice) return;
    const keys = (['DAILY', 'WEEKLY', 'ALL_TIME'] as const).map((p) => periodKey(p, f.finishedAt));
    const cash = f.kind === 'CASH' || f.kind === 'PRIVATE';
    for (const key of keys) {
      if (cash) this.bump('CHIPS_WON', key, f.userId, f.delta);
      if (f.won) this.bump('HANDS_WON', key, f.userId, 1);
    }
  }

  private build(board: LeaderboardBoard, key: string): LeaderboardEntry[] {
    let values: [string, number][];
    if (board === 'LEVEL') {
      values = this.progression.knownUsers().map((id) => {
        const u = this.users.findById(id);
        // Level first, XP breaks ties.
        return [id, u ? u.level * 1e9 + u.xp : 0];
      });
    } else values = [...(this.counters.get(`${board}:${key}`) ?? new Map<string, number>())];
    const rows: LeaderboardEntry[] = [];
    for (const [userId, v] of values.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
      const u = this.users.findById(userId);
      if (!u || !this.privacy.showInLeaderboards(userId)) continue;
      // Same fields as ProfileService.publicCard (accounts).
      rows.push({
        rank: rows.length + 1,
        userId,
        ...(u.playerId ? { playerId: u.playerId } : {}),
        country: u.country ?? null,
        username: u.username,
        avatar: u.avatar,
        level: u.level,
        value: board === 'LEVEL' ? u.level : v,
      });
    }
    return rows;
  }

  get(board: LeaderboardBoard, period: LeaderboardPeriod, viewerId: string): LeaderboardResponse {
    const now = this.clock();
    const key = periodKey(board === 'LEVEL' ? 'ALL_TIME' : period, now);
    const cacheKey = `${board}:${period}`;
    let snap = this.snapshots.get(cacheKey);
    if (!snap || snap.periodKey !== key || now - snap.generatedAt >= SNAPSHOT_TTL_MS) {
      snap = { generatedAt: now, periodKey: key, rows: this.build(board, key) };
      this.snapshots.set(cacheKey, snap);
    }
    return {
      board,
      period,
      periodKey: key,
      generatedAt: snap.generatedAt,
      entries: snap.rows.slice(0, TOP_N),
      me: snap.rows.find((r) => r.userId === viewerId) ?? null,
    };
  }
}
