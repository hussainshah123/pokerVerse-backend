import { createHash } from 'node:crypto';
import type { MissionPeriod } from '../../contracts/progression.contracts.js';
import { handRank, type UserHandFacts } from '../tables/hand-facts.js';

export interface MissionTemplate {
  id: string;
  period: MissionPeriod;
  title: string;
  description: string;
  target: number;
  chips: number;
  /** Player XP on claim. */
  xp: number;
  seasonXp: number;
  cosmetics?: string[];
  /** Progress this hand adds. */
  progress(f: UserHandFacts): number;
}

const atLeast = (f: UserHandFacts, name: string) => f.showdownWin && handRank(f.winningHand) >= handRank(name);

export const DAILY_POOL: MissionTemplate[] = [
  { id: 'PLAY_HANDS', period: 'DAILY', title: 'Warm Up', description: 'Play 10 hands', target: 10, chips: 1_000, xp: 25, seasonXp: 150, progress: () => 1 },
  { id: 'WIN_HANDS', period: 'DAILY', title: 'Winner', description: 'Win 3 hands', target: 3, chips: 1_500, xp: 25, seasonXp: 150, progress: (f) => (f.won ? 1 : 0) },
  { id: 'SEE_FLOPS', period: 'DAILY', title: 'Flop Watcher', description: 'See 5 flops', target: 5, chips: 1_000, xp: 25, seasonXp: 150, progress: (f) => (f.sawFlop ? 1 : 0) },
  { id: 'WIN_PAIR_PLUS', period: 'DAILY', title: 'Made Hand', description: 'Win a showdown with a pair or better', target: 1, chips: 1_500, xp: 25, seasonXp: 150, progress: (f) => (atLeast(f, 'Pair') ? 1 : 0) },
  { id: 'GO_ALL_IN', period: 'DAILY', title: 'Fearless', description: 'Go all-in once', target: 1, chips: 1_000, xp: 25, seasonXp: 150, progress: (f) => (f.wentAllIn ? 1 : 0) },
  { id: 'WIN_SHOWDOWNS', period: 'DAILY', title: 'Showtime', description: 'Win 2 showdowns', target: 2, chips: 2_000, xp: 25, seasonXp: 150, progress: (f) => (f.showdownWin ? 1 : 0) },
  { id: 'PLAY_CASH_HANDS', period: 'DAILY', title: 'Real Stakes', description: 'Play 5 hands at cash or private tables', target: 5, chips: 1_500, xp: 25, seasonXp: 150, progress: (f) => (f.kind === 'CASH' || f.kind === 'PRIVATE' ? 1 : 0) },
  { id: 'WIN_BIG_POT', period: 'DAILY', title: 'Big Pot', description: 'Win a pot of 40 big blinds or more', target: 1, chips: 2_000, xp: 25, seasonXp: 150, progress: (f) => (f.bigPot ? 1 : 0) },
];

export const WEEKLY_POOL: MissionTemplate[] = [
  { id: 'PLAY_HANDS_W', period: 'WEEKLY', title: 'Marathon', description: 'Play 100 hands', target: 100, chips: 10_000, xp: 100, seasonXp: 500, progress: () => 1 },
  { id: 'WIN_HANDS_W', period: 'WEEKLY', title: 'Champion', description: 'Win 25 hands', target: 25, chips: 12_000, xp: 100, seasonXp: 500, progress: (f) => (f.won ? 1 : 0) },
  { id: 'WIN_SHOWDOWNS_W', period: 'WEEKLY', title: 'Card Reader', description: 'Win 10 showdowns', target: 10, chips: 10_000, xp: 100, seasonXp: 500, progress: (f) => (f.showdownWin ? 1 : 0) },
  { id: 'SEE_FLOPS_W', period: 'WEEKLY', title: 'Flop Fanatic', description: 'See 50 flops', target: 50, chips: 8_000, xp: 100, seasonXp: 500, progress: (f) => (f.sawFlop ? 1 : 0) },
  { id: 'WIN_FLUSH_PLUS_W', period: 'WEEKLY', title: 'Monster Hand', description: 'Win a showdown with a flush or better', target: 1, chips: 15_000, xp: 100, seasonXp: 500, cosmetics: ['felt_sapphire'], progress: (f) => (atLeast(f, 'Flush') ? 1 : 0) },
  { id: 'ALL_IN_WINS_W', period: 'WEEKLY', title: 'Shove Master', description: 'Win 3 all-ins', target: 3, chips: 12_000, xp: 100, seasonXp: 500, cosmetics: ['chip_emerald'], progress: (f) => (f.allInWon ? 1 : 0) },
  { id: 'PLAY_CASH_HANDS_W', period: 'WEEKLY', title: 'High Roller', description: 'Play 50 hands at cash or private tables', target: 50, chips: 12_000, xp: 100, seasonXp: 500, cosmetics: ['emotes_party'], progress: (f) => (f.kind === 'CASH' || f.kind === 'PRIVATE' ? 1 : 0) },
];

export const DAILY_COUNT = 3;
export const WEEKLY_COUNT = 3;

const DAY = 24 * 60 * 60 * 1000;

export function dailyKey(now: number): string {
  return `D${new Date(now).toISOString().slice(0, 10)}`;
}

/** ISO-8601 week, e.g. W2026-48. */
export function weeklyKey(now: number): string {
  const d = new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate()));
  const dow = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dow);
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((d.getTime() - yearStart) / DAY + 1) / 7);
  return `W${d.getUTCFullYear()}-${String(week).padStart(2, '0')}`;
}

export function dailyEnd(now: number): number {
  return Math.floor(now / DAY) * DAY + DAY;
}

/** Next Monday 00:00 UTC. */
export function weeklyEnd(now: number): number {
  const startOfDay = Math.floor(now / DAY) * DAY;
  const dow = new Date(now).getUTCDay() || 7; // Mon=1..Sun=7
  return startOfDay + (8 - dow) * DAY;
}

/** Deterministic per user + period: the same missions on every device and after restarts. */
export function rotate(pool: MissionTemplate[], userId: string, periodKey: string, count: number): MissionTemplate[] {
  const seed = createHash('sha256').update(`${userId}|${periodKey}`).digest();
  const list = pool.slice();
  for (let i = list.length - 1; i > 0; i--) {
    const j = seed.readUInt16BE((i * 2) % 30) % (i + 1);
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list.slice(0, count);
}
