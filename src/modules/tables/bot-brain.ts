import type { Card, LegalActions } from '../../contracts/game.contracts.js';
import { rankValue, suitOf } from '../poker-engine/cards.js';
import { evaluateBest, HandCategory } from '../poker-engine/evaluator.js';
import type { PlayerAction } from '../poker-engine/poker-hand.js';

/**
 * Practice-table opponent. Simple, readable heuristics; it only ever sees its
 * own hole cards and the public board. Bots never play on wallet-backed tables.
 * Math.random is fine here: it drives bot personality, not the deck.
 */
export function decideBotAction(input: {
  hole: Card[];
  board: Card[];
  legal: LegalActions;
  pot: number;
  bigBlind: number;
  random?: () => number;
}): PlayerAction {
  const { hole, board, legal, pot, bigBlind } = input;
  const rnd = input.random ?? Math.random;
  const strength = board.length === 0 ? preflopStrength(hole) : postflopStrength(hole, board);
  const potOdds = legal.callAmount / Math.max(1, pot + legal.callAmount);

  const raiseTo = (fraction: number): PlayerAction | null => {
    if (!legal.raiseKind) return null;
    const target = Math.round(Math.max(legal.minRaiseTo, legal.minRaiseTo - legal.callAmount + pot * fraction) / bigBlind) * bigBlind;
    const amount = Math.min(legal.maxRaiseTo, Math.max(legal.minRaiseTo, target));
    return amount >= legal.maxRaiseTo ? { type: 'ALL_IN' } : { type: legal.raiseKind, amount };
  };

  if (strength > 0.85 && rnd() < 0.7) return raiseTo(0.75) ?? callOrCheck(legal);
  if (strength > 0.6) {
    if (rnd() < 0.35) return raiseTo(0.5) ?? callOrCheck(legal);
    return callOrCheck(legal);
  }
  if (legal.canCheck) {
    return rnd() < 0.12 ? (raiseTo(0.4) ?? { type: 'CHECK' }) : { type: 'CHECK' };
  }
  if (strength > potOdds + 0.15 || (legal.callAmount <= bigBlind && rnd() < 0.6)) return callOrCheck(legal);
  return { type: 'FOLD' };
}

function callOrCheck(legal: LegalActions): PlayerAction {
  if (legal.canCheck) return { type: 'CHECK' };
  if (legal.callAmount > 0) return { type: 'CALL' };
  return legal.canAllIn ? { type: 'ALL_IN' } : { type: 'FOLD' };
}

/** 0..1, rough Chen-style score. */
export function preflopStrength(hole: Card[]): number {
  const [a, b] = hole.map(rankValue).sort((x, y) => y - x);
  const suited = suitOf(hole[0]) === suitOf(hole[1]);
  let s = a / 14 / 2;
  if (a === b) s = 0.5 + (a / 14) * 0.5;
  else {
    if (suited) s += 0.08;
    const gap = a - b;
    if (gap === 1) s += 0.07;
    else if (gap === 2) s += 0.04;
    if (b >= 10) s += 0.15;
  }
  return Math.min(1, s);
}

export function postflopStrength(hole: Card[], board: Card[]): number {
  const v = evaluateBest([...hole, ...board]);
  const boardOnly = board.length >= 5 ? evaluateBest(board).category : -1;
  if (v.category === boardOnly) return 0.25; // playing the board
  switch (v.category) {
    case HandCategory.HighCard:
      return 0.15;
    case HandCategory.Pair:
      return v.ranks[0] >= 11 ? 0.62 : 0.45;
    case HandCategory.TwoPair:
      return 0.75;
    case HandCategory.ThreeOfAKind:
      return 0.85;
    default:
      return 0.95;
  }
}
