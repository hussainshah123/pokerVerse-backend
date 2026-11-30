import type { PotView } from '../../contracts/game.contracts.js';

export interface Contribution {
  seat: number;
  committed: number;
  folded: boolean;
}

/**
 * Split total contributions into a main pot and side pots.
 *
 * Layers are cut at every distinct commitment level of a non-folded player.
 * A pot is contested by the non-folded players who covered that layer.
 * Folded players' chips fall into the layers they reached.
 */
export function computePots(contribs: Contribution[]): PotView[] {
  const live = contribs.filter((c) => !c.folded && c.committed > 0);
  const levels = [...new Set(live.map((c) => c.committed))].sort((a, b) => a - b);
  const pots: PotView[] = [];
  let prev = 0;
  for (const level of levels) {
    let amount = 0;
    for (const c of contribs) amount += Math.max(0, Math.min(c.committed, level) - prev);
    const eligibleSeats = live
      .filter((c) => c.committed >= level)
      .map((c) => c.seat)
      .sort((a, b) => a - b);
    if (amount > 0) pots.push({ amount, eligibleSeats });
    prev = level;
  }
  // Dead money above the highest live level (only folded players reached it).
  const leftover = contribs.reduce((s, c) => s + Math.max(0, c.committed - prev), 0);
  if (leftover > 0) {
    if (pots.length) pots[pots.length - 1].amount += leftover;
    else pots.push({ amount: leftover, eligibleSeats: [] });
  }
  // Merge neighbouring pots with identical eligibility.
  const merged: PotView[] = [];
  for (const p of pots) {
    const last = merged[merged.length - 1];
    if (last && last.eligibleSeats.join(',') === p.eligibleSeats.join(',')) {
      last.amount += p.amount;
    } else merged.push({ amount: p.amount, eligibleSeats: p.eligibleSeats.slice() });
  }
  return merged;
}

/**
 * Split `amount` between winners in integer chips. Odd chips go one at a time
 * to winners in `oddChipOrder` (first seats clockwise from the dealer).
 */
export function splitPot(amount: number, winners: number[], oddChipOrder: number[]): Map<number, number> {
  const out = new Map<number, number>();
  if (!winners.length) return out;
  const share = Math.floor(amount / winners.length);
  let rem = amount - share * winners.length;
  for (const w of winners) out.set(w, share);
  for (const seat of oddChipOrder) {
    if (rem <= 0) break;
    if (out.has(seat)) {
      out.set(seat, out.get(seat)! + 1);
      rem--;
    }
  }
  return out;
}
