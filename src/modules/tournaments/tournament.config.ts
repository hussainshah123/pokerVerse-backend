import type { BlindLevel } from '../../contracts/progression.contracts.js';

const lv = (minutes: number, rows: [number, number, number][], breakAfter = 0): BlindLevel[] => {
  const out: BlindLevel[] = [];
  rows.forEach(([sb, bb, ante], i) => {
    out.push({ level: out.length + 1, smallBlind: sb, bigBlind: bb, ante, minutes });
    if (breakAfter && (i + 1) % breakAfter === 0 && i < rows.length - 1) {
      out.push({ level: out.length + 1, smallBlind: sb, bigBlind: bb, ante, minutes: 5, isBreak: true });
    }
  });
  return out;
};

const BASE: [number, number, number][] = [
  [10, 20, 0], [15, 30, 0], [25, 50, 0], [50, 100, 10], [75, 150, 15], [100, 200, 25], [150, 300, 25], [200, 400, 50],
  [300, 600, 75], [400, 800, 100], [500, 1_000, 100], [750, 1_500, 200], [1_000, 2_000, 300], [1_500, 3_000, 400],
  [2_000, 4_000, 500], [3_000, 6_000, 750], [5_000, 10_000, 1_000], [7_500, 15_000, 1_500], [10_000, 20_000, 2_000],
];

export const STRUCTURES = {
  TURBO: lv(4, BASE),
  STANDARD: lv(8, BASE, 6),
  DEEP: lv(12, BASE, 6),
  SNG: lv(5, BASE),
};

export interface ScheduledTemplate {
  templateId: string;
  name: string;
  /** Recurs every N minutes, aligned to UTC midnight… */
  everyMinutes?: number;
  /** …or once a day at this UTC hour. */
  dailyAtUtcHour?: number;
  buyIn: number;
  guarantee: number;
  startingStack: number;
  maxPlayers: number;
  minPlayers: number;
  tableSize: 6 | 9;
  structure: BlindLevel[];
  lateRegLevels: number;
  reEntry: boolean;
  /** Registration opens this long before the start. */
  registrationOpensMinutes: number;
}

/** Recurring schedule. Prizes are virtual chips only (spec §15.4). */
export const SCHEDULE: ScheduledTemplate[] = [
  { templateId: 'hourly-freeroll', name: 'Hourly Freeroll', everyMinutes: 60, buyIn: 0, guarantee: 20_000, startingStack: 3_000, maxPlayers: 54, minPlayers: 6, tableSize: 9, structure: STRUCTURES.TURBO, lateRegLevels: 2, reEntry: false, registrationOpensMinutes: 55 },
  { templateId: 'turbo-1k', name: '1K Turbo', everyMinutes: 30, buyIn: 1_000, guarantee: 0, startingStack: 2_000, maxPlayers: 27, minPlayers: 3, tableSize: 9, structure: STRUCTURES.TURBO, lateRegLevels: 2, reEntry: true, registrationOpensMinutes: 25 },
  { templateId: 'main-event', name: 'Daily Main Event', dailyAtUtcHour: 20, buyIn: 10_000, guarantee: 250_000, startingStack: 10_000, maxPlayers: 180, minPlayers: 6, tableSize: 9, structure: STRUCTURES.DEEP, lateRegLevels: 4, reEntry: true, registrationOpensMinutes: 6 * 60 },
];

export interface SitAndGoTemplate {
  templateId: string;
  name: string;
  buyIn: number;
  startingStack: number;
  players: 6 | 9;
  handsPerLevel: number;
}

export const SIT_AND_GOS: SitAndGoTemplate[] = [
  { templateId: 'sng-1k', name: 'Sit & Go 1K', buyIn: 1_000, startingStack: 1_500, players: 6, handsPerLevel: 10 },
  { templateId: 'sng-10k', name: 'Sit & Go 10K', buyIn: 10_000, startingStack: 1_500, players: 6, handsPerLevel: 10 },
];

/**
 * Payout percentages by number of entries: ≤ 6 → 65/35; ≤ 18 → 50/30/20;
 * otherwise the top 15 % on a decaying curve. Sums to 100.
 */
export function payoutPercents(entries: number): number[] {
  if (entries <= 1) return [100];
  if (entries <= 6) return [65, 35];
  if (entries <= 18) return [50, 30, 20];
  const paid = Math.max(4, Math.floor(entries * 0.15));
  const weights = Array.from({ length: paid }, (_, i) => 1 / Math.pow(i + 1, 1.1));
  const total = weights.reduce((a, b) => a + b, 0);
  // Percent with one decimal, rounded down; the remainder goes to first place.
  const pcts = weights.map((w) => Math.floor((w / total) * 1000) / 10);
  const rest = Math.round((100 - pcts.reduce((a, b) => a + b, 0)) * 10) / 10;
  pcts[0] = Math.round((pcts[0] + rest) * 10) / 10;
  return pcts;
}

/** Integer prizes for a pool; rounding leftovers go to first place. */
export function prizeAmounts(pool: number, entries: number): number[] {
  const pcts = payoutPercents(entries);
  const amounts = pcts.map((p) => Math.floor((pool * p) / 100));
  amounts[0] += pool - amounts.reduce((a, b) => a + b, 0);
  return amounts;
}

/** Split players into `tables` tables whose sizes differ by at most one. */
export function seatingPlan<T>(players: T[], tableSize: number): T[][] {
  const n = Math.max(1, Math.ceil(players.length / tableSize));
  const tables: T[][] = Array.from({ length: n }, () => []);
  players.forEach((p, i) => tables[i % n].push(p));
  return tables;
}
