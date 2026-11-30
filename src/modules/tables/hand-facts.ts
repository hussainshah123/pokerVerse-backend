import type { TableKind } from '../../contracts/game.contracts.js';
import type { FinishedHand } from './tables.service.js';

/** Hand categories by strength; 'Royal Flush' is split out of Straight Flush. */
export const HAND_RANKS = [
  'High Card',
  'Pair',
  'Two Pair',
  'Three of a Kind',
  'Straight',
  'Flush',
  'Full House',
  'Four of a Kind',
  'Straight Flush',
  'Royal Flush',
] as const;
export type HandRankName = (typeof HAND_RANKS)[number];

export function handRank(name: string | null | undefined): number {
  return name ? HAND_RANKS.indexOf(name as HandRankName) : -1;
}

/** A pot this big (in big blinds) counts as a "big pot". */
export const BIG_POT_BB = 40;

/** What one human did in one finished hand (input to XP, missions, boards, season). */
export interface UserHandFacts {
  userId: string;
  handId: string;
  tableId: string;
  kind: TableKind;
  bigBlind: number;
  finishedAt: number;
  /** Net chips for this hand. */
  delta: number;
  /** Net winner of the hand. */
  won: boolean;
  /** Chips collected from pots. */
  wonAmount: number;
  /** Total chips in the middle. */
  potSize: number;
  wentToShowdown: boolean;
  /** Won (part of) a pot at showdown. */
  showdownWin: boolean;
  /** Best hand name this player won a showdown pot with (null if none). */
  winningHand: HandRankName | null;
  sawFlop: boolean;
  wentAllIn: boolean;
  allInWon: boolean;
  bigPot: boolean;
  /** Opponents who lost their last chip in a hand this player won. */
  bustedOpponents: number;
  /** Practice tables: bots and play chips. */
  isPractice: boolean;
  /** Voluntarily put chips in preflop (call/bet/raise/all-in; blinds don't count). */
  vpip: boolean;
  /** Raised (or bet/shoved) preflop. */
  pfr: boolean;
  /** Five cards of the winning showdown hand (null unless showdownWin). */
  bestFive: string[] | null;
}

export function factsFor(hand: FinishedHand): UserHandFacts[] {
  const { result, summary } = hand;
  const potSize = result.awards.reduce((s, a) => s + a.amount, 0);
  const out: UserHandFacts[] = [];
  for (const p of summary.participants) {
    if (p.isBot || p.userId.startsWith('bot:')) continue;
    const delta = result.deltas.find((d) => d.userId === p.userId)?.delta ?? 0;
    const wonAmount = result.awards.reduce((s, a) => s + a.winners.filter((w) => w.userId === p.userId).reduce((x, w) => x + w.amount, 0), 0);
    const sd = result.showdown.find((h) => h.userId === p.userId);
    const showdownWin = !!sd && result.wentToShowdown && wonAmount > 0;
    const won = delta > 0;
    const busted = summary.busted.filter((u) => u !== p.userId);
    const pre = summary.actions.filter((a) => a.userId === p.userId && a.street === 'PREFLOP' && !a.timedOut);
    const pfr = pre.some((a) => a.type === 'RAISE' || a.type === 'BET' || a.type === 'ALL_IN');
    const vpip = pfr || pre.some((a) => a.type === 'CALL');
    out.push({
      userId: p.userId,
      handId: result.handId,
      tableId: hand.tableId,
      kind: hand.kind,
      bigBlind: summary.bigBlind,
      finishedAt: summary.finishedAt,
      delta,
      won,
      wonAmount,
      potSize,
      wentToShowdown: !!sd,
      showdownWin,
      winningHand: showdownWin && handRank(sd.handName) >= 0 ? (sd.handName as HandRankName) : null,
      sawFlop: p.sawFlop,
      wentAllIn: p.wentAllIn,
      allInWon: p.wentAllIn && won,
      bigPot: won && potSize >= BIG_POT_BB * summary.bigBlind,
      bustedOpponents: won ? busted.length : 0,
      isPractice: hand.kind === 'PRACTICE',
      vpip,
      pfr,
      bestFive: showdownWin ? sd.bestFive.slice() : null,
    });
  }
  return out;
}
