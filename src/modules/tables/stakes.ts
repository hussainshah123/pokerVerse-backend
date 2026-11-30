import type { StakeBand } from '../../contracts/progression.contracts.js';
import type { TableConfig } from './table.js';

export const STAKE_BANDS: readonly StakeBand[] = ['micro', 'low', 'mid', 'high'];

/** Stake band by big blind: micro ≤ 20, low ≤ 100, mid ≤ 500, high above. */
export function stakeBand(bigBlind: number): StakeBand {
  if (bigBlind <= 20) return 'micro';
  if (bigBlind <= 100) return 'low';
  if (bigBlind <= 500) return 'mid';
  return 'high';
}

/** Template used to open a new cash table when none exists for a requested stake. */
export const STAKE_TEMPLATES: Record<StakeBand, { title: string; smallBlind: number; bigBlind: number; minBuyIn: number; maxBuyIn: number }> = {
  micro: { title: 'Micro Stakes', smallBlind: 10, bigBlind: 20, minBuyIn: 400, maxBuyIn: 2_000 },
  low: { title: 'Low Stakes', smallBlind: 50, bigBlind: 100, minBuyIn: 2_000, maxBuyIn: 10_000 },
  mid: { title: 'Mid Stakes', smallBlind: 250, bigBlind: 500, minBuyIn: 10_000, maxBuyIn: 50_000 },
  high: { title: 'High Rollers', smallBlind: 1_000, bigBlind: 2_000, minBuyIn: 40_000, maxBuyIn: 200_000 },
};

export function templateConfig(band: StakeBand, seats: 2 | 6 | 9): Omit<TableConfig, 'id'> {
  const t = STAKE_TEMPLATES[band];
  const format = seats === 2 ? 'Heads-Up' : seats === 9 ? 'Full Ring' : '6-Max';
  return {
    name: `${t.title} ${format}`,
    kind: 'CASH',
    maxSeats: seats,
    smallBlind: t.smallBlind,
    bigBlind: t.bigBlind,
    minBuyIn: t.minBuyIn,
    maxBuyIn: t.maxBuyIn,
  };
}
