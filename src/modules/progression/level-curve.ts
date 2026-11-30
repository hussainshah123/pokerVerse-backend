import type { RewardBundle } from '../../contracts/progression.contracts.js';
import type { UserHandFacts } from '../tables/hand-facts.js';

export const MAX_LEVEL = 100;

/** Lifetime XP needed to reach level n (level 1 = 0). Step from n to n+1 is 100 + 50·(n-1). */
export function xpForLevel(n: number): number {
  const k = Math.max(1, Math.min(MAX_LEVEL, Math.floor(n))) - 1;
  return 100 * k + 25 * k * (k - 1);
}

export function levelForXp(xp: number): number {
  let lvl = 1;
  while (lvl < MAX_LEVEL && xpForLevel(lvl + 1) <= xp) lvl++;
  return lvl;
}

/** Cosmetics unlocked at specific levels. */
export const LEVEL_COSMETICS: Record<number, string> = {
  5: 'frame_bronze',
  10: 'frame_silver',
  15: 'cardback_midnight',
  20: 'frame_gold',
  25: 'chip_gold',
  30: 'frame_diamond',
  50: 'chip_diamond',
};

/** Reward for reaching `level`: 250 chips per level, doubled every 5th level, plus level cosmetics. */
export function levelReward(level: number): RewardBundle {
  const base = 250 * level;
  return { chips: level % 5 === 0 ? base * 2 : base, cosmetics: LEVEL_COSMETICS[level] ? [LEVEL_COSMETICS[level]] : [] };
}

export const PRACTICE_XP_FACTOR = 0.25;

/** XP for one hand, split by source: base for playing, bonus for winning. Practice earns a quarter. */
export function handXp(f: UserHandFacts, multiplier = 1): { hand: number; win: number } {
  let hand = 10;
  let win = (f.won ? 15 : 0) + (f.showdownWin ? 10 : 0) + (f.bigPot ? 20 : 0);
  if (f.isPractice) {
    hand = Math.ceil(hand * PRACTICE_XP_FACTOR);
    win = Math.ceil(win * PRACTICE_XP_FACTOR);
  }
  return { hand: Math.floor(hand * multiplier), win: Math.floor(win * multiplier) };
}
