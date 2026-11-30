import type { Card } from '../../contracts/game.contracts.js';
import { rankValue, suitOf } from './cards.js';

export enum HandCategory {
  HighCard = 0,
  Pair = 1,
  TwoPair = 2,
  ThreeOfAKind = 3,
  Straight = 4,
  Flush = 5,
  FullHouse = 6,
  FourOfAKind = 7,
  StraightFlush = 8,
}

const CATEGORY_NAMES: Record<HandCategory, string> = {
  [HandCategory.HighCard]: 'High Card',
  [HandCategory.Pair]: 'Pair',
  [HandCategory.TwoPair]: 'Two Pair',
  [HandCategory.ThreeOfAKind]: 'Three of a Kind',
  [HandCategory.Straight]: 'Straight',
  [HandCategory.Flush]: 'Flush',
  [HandCategory.FullHouse]: 'Full House',
  [HandCategory.FourOfAKind]: 'Four of a Kind',
  [HandCategory.StraightFlush]: 'Straight Flush',
};

export interface HandValue {
  category: HandCategory;
  /** Ordered tiebreak ranks, most significant first. */
  ranks: number[];
  /** Single comparable number: higher is better. */
  score: number;
  name: string;
  bestFive: Card[];
}

function encode(category: number, ranks: number[]): number {
  // 6 base-15 digits: category + up to 5 tiebreakers.
  let score = category;
  for (let i = 0; i < 5; i++) score = score * 15 + (ranks[i] ?? 0);
  return score;
}

/** Highest straight top-card in a set of distinct rank values, or 0. Handles A-2-3-4-5. */
function straightHigh(values: Set<number>): number {
  for (let high = 14; high >= 5; high--) {
    let ok = true;
    for (let k = 0; k < 5; k++) {
      const v = high - k === 1 ? 14 : high - k;
      if (!values.has(v)) {
        ok = false;
        break;
      }
    }
    if (ok) return high;
  }
  return 0;
}

/** Evaluate exactly five cards. */
export function evaluateFive(cards: Card[]): HandValue {
  if (cards.length !== 5) throw new Error('evaluateFive needs 5 cards');
  const values = cards.map(rankValue).sort((a, b) => b - a);
  const isFlush = cards.every((c) => suitOf(c) === suitOf(cards[0]));
  const distinct = new Set(values);
  const sHigh = distinct.size === 5 ? straightHigh(distinct) : 0;

  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  // Groups sorted by count desc, then rank desc.
  const groups = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const groupRanks = groups.map((g) => g[0]);

  let category: HandCategory;
  let ranks: number[];
  if (sHigh && isFlush) {
    category = HandCategory.StraightFlush;
    ranks = [sHigh];
  } else if (groups[0][1] === 4) {
    category = HandCategory.FourOfAKind;
    ranks = groupRanks;
  } else if (groups[0][1] === 3 && groups[1][1] === 2) {
    category = HandCategory.FullHouse;
    ranks = groupRanks;
  } else if (isFlush) {
    category = HandCategory.Flush;
    ranks = values;
  } else if (sHigh) {
    category = HandCategory.Straight;
    ranks = [sHigh];
  } else if (groups[0][1] === 3) {
    category = HandCategory.ThreeOfAKind;
    ranks = groupRanks;
  } else if (groups[0][1] === 2 && groups[1][1] === 2) {
    category = HandCategory.TwoPair;
    ranks = groupRanks;
  } else if (groups[0][1] === 2) {
    category = HandCategory.Pair;
    ranks = groupRanks;
  } else {
    category = HandCategory.HighCard;
    ranks = values;
  }

  const name =
    category === HandCategory.StraightFlush && sHigh === 14
      ? 'Royal Flush'
      : CATEGORY_NAMES[category];
  return { category, ranks, score: encode(category, ranks), name, bestFive: cards.slice() };
}

/** Best five-card hand from 5–7 cards. */
export function evaluateBest(cards: Card[]): HandValue {
  if (cards.length < 5 || cards.length > 7) throw new Error('evaluateBest needs 5-7 cards');
  if (new Set(cards).size !== cards.length) throw new Error('Duplicate cards');
  let best: HandValue | null = null;
  const n = cards.length;
  for (let a = 0; a < n - 4; a++)
    for (let b = a + 1; b < n - 3; b++)
      for (let c = b + 1; c < n - 2; c++)
        for (let d = c + 1; d < n - 1; d++)
          for (let e = d + 1; e < n; e++) {
            const v = evaluateFive([cards[a], cards[b], cards[c], cards[d], cards[e]]);
            if (!best || v.score > best.score) best = v;
          }
  return best!;
}
