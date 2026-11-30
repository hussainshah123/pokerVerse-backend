import type { Card } from '../../contracts/game.contracts.js';
import { freshDeck } from './cards.js';
import { PokerHand, type SeatInput } from './poker-hand.js';
import { computePots, splitPot } from './pots.js';

/**
 * Build a deck so that seats get the given hole cards and the board comes out
 * as given. Dealing goes two rounds clockwise from the dealer's left, then
 * burn+flop, burn+turn, burn+river.
 */
function riggedDeck(order: number[], holes: Record<number, [Card, Card]>, board: Card[]): Card[] {
  const used = new Set<Card>([...Object.values(holes).flat(), ...board]);
  const filler = freshDeck().filter((c) => !used.has(c));
  const take = () => filler.shift()!;
  const deck: Card[] = [];
  for (let r = 0; r < 2; r++) for (const s of order) deck.push(holes[s]?.[r] ?? take());
  deck.push(take(), board[0], board[1], board[2], take(), board[3], take(), board[4]);
  return [...deck, ...filler];
}

const players = (...stacks: number[]): SeatInput[] =>
  stacks.map((stack, i) => ({ seat: i, userId: `u${i}`, stack }));

describe('PokerHand', () => {
  it('posts blinds and starts with UTG in a 6-max hand', () => {
    const hand = new PokerHand({ handId: 'h', handNumber: 1, players: players(1000, 1000, 1000, 1000, 1000, 1000), dealerSeat: 0, smallBlind: 5, bigBlind: 10 });
    const ev = hand.start();
    expect(ev[0]).toEqual({ type: 'BLINDS', smallBlind: { seat: 1, amount: 5 }, bigBlind: { seat: 2, amount: 10 } });
    expect(hand.turnSeat).toBe(3);
    expect(hand.totalPot()).toBe(15);
    for (const s of hand.seats) expect(hand.holeCards(s)).toHaveLength(2);
    const all = hand.seats.flatMap((s) => hand.holeCards(s)!);
    expect(new Set(all).size).toBe(12);
  });

  it('heads-up: dealer posts SB and acts first preflop, BB acts first postflop', () => {
    const hand = new PokerHand({ handId: 'h', handNumber: 1, players: players(1000, 1000), dealerSeat: 0, smallBlind: 5, bigBlind: 10 });
    hand.start();
    expect(hand.smallBlindSeat).toBe(0);
    expect(hand.bigBlindSeat).toBe(1);
    expect(hand.turnSeat).toBe(0);
    expect(hand.act(0, { type: 'CALL' }).ok).toBe(true);
    // BB gets the option
    expect(hand.turnSeat).toBe(1);
    expect(hand.legalActions(1)!.canCheck).toBe(true);
    expect(hand.act(1, { type: 'CHECK' }).ok).toBe(true);
    expect(hand.street).toBe('FLOP');
    expect(hand.turnSeat).toBe(1);
  });

  it('rejects out-of-turn and illegal actions', () => {
    const hand = new PokerHand({ handId: 'h', handNumber: 1, players: players(1000, 1000, 1000), dealerSeat: 0, smallBlind: 5, bigBlind: 10 });
    hand.start();
    expect(hand.turnSeat).toBe(0);
    expect(hand.act(1, { type: 'FOLD' })).toEqual({ ok: false, error: 'NOT_YOUR_TURN' });
    expect(hand.act(0, { type: 'CHECK' })).toEqual({ ok: false, error: 'CANNOT_CHECK' });
    expect(hand.act(0, { type: 'BET', amount: 50 })).toEqual({ ok: false, error: 'CANNOT_BET' });
    expect(hand.act(0, { type: 'RAISE', amount: 15 })).toEqual({ ok: false, error: 'BELOW_MIN_RAISE' });
    expect(hand.act(0, { type: 'RAISE', amount: 5000 })).toEqual({ ok: false, error: 'AMOUNT_EXCEEDS_STACK' });
    expect(hand.act(0, { type: 'RAISE', amount: 20 }).ok).toBe(true);
  });

  it('tracks min-raise as the size of the last full raise', () => {
    const hand = new PokerHand({ handId: 'h', handNumber: 1, players: players(1000, 1000, 1000), dealerSeat: 0, smallBlind: 5, bigBlind: 10 });
    hand.start();
    hand.act(0, { type: 'RAISE', amount: 40 }); // raise by 30
    expect(hand.legalActions(1)!.minRaiseTo).toBe(70);
    hand.act(1, { type: 'RAISE', amount: 100 }); // raise by 60
    expect(hand.legalActions(2)!.minRaiseTo).toBe(160);
  });

  it('a short all-in does not reopen raising for players who already acted', () => {
    const hand = new PokerHand({ handId: 'h', handNumber: 1, players: players(1000, 1000, 125), dealerSeat: 0, smallBlind: 5, bigBlind: 10 });
    hand.start(); // SB=1, BB=2, UTG/BTN=0
    hand.act(0, { type: 'RAISE', amount: 100 });
    hand.act(1, { type: 'CALL' });
    hand.act(2, { type: 'ALL_IN' }); // to 125: raise by 25 < 90
    const legal = hand.legalActions(0)!;
    expect(legal.callAmount).toBe(25);
    expect(legal.raiseKind).toBeNull();
    expect(legal.canAllIn).toBe(false);
    hand.act(0, { type: 'CALL' });
    expect(hand.legalActions(1)!.raiseKind).toBeNull();
  });

  it('awards everything to the last player when others fold and refunds the uncalled bet', () => {
    const hand = new PokerHand({ handId: 'h', handNumber: 1, players: players(1000, 1000, 1000), dealerSeat: 0, smallBlind: 5, bigBlind: 10 });
    hand.start();
    hand.act(0, { type: 'RAISE', amount: 300 });
    hand.act(1, { type: 'FOLD' });
    const r = hand.act(2, { type: 'FOLD' });
    expect(r.ok).toBe(true);
    expect(hand.isFinished).toBe(true);
    const res = hand.result!;
    expect(res.wentToShowdown).toBe(false);
    expect(res.showdown).toEqual([]);
    expect(Object.fromEntries(res.deltas.map((d) => [d.seat, d.delta]))).toEqual({ 0: 15, 1: -5, 2: -10 });
    expect([...hand.finalStacks().values()].reduce((a, b) => a + b)).toBe(3000);
  });

  it('runs out the board when everyone is all-in and builds side pots', () => {
    // seat0 short (100), seat1 medium (300), seat2 big (1000)
    const order = [1, 2, 0];
    const deck = riggedDeck(
      order,
      { 0: ['Ah', 'Ad'], 1: ['Kh', 'Kd'], 2: ['Qh', 'Qd'] },
      ['2c', '7s', '9d', '3h', '4c'],
    );
    const hand = new PokerHand({ handId: 'h', handNumber: 1, players: players(100, 300, 1000), dealerSeat: 0, smallBlind: 5, bigBlind: 10, deck });
    hand.start();
    hand.act(0, { type: 'ALL_IN' });
    hand.act(1, { type: 'ALL_IN' });
    const r = hand.act(2, { type: 'CALL' });
    expect(r.ok).toBe(true);
    expect(hand.isFinished).toBe(true);
    const res = hand.result!;
    expect(res.board).toEqual(['2c', '7s', '9d', '3h', '4c']);
    expect(res.awards.map((a) => [a.amount, a.winners.map((w) => w.seat)])).toEqual([
      [300, [0]],
      [400, [1]],
    ]);
    const stacks = hand.finalStacks();
    expect(stacks.get(0)).toBe(300);
    expect(stacks.get(1)).toBe(400);
    expect(stacks.get(2)).toBe(700); // 700 uncalled refunded
    expect(res.showdown.map((s) => s.handName)).toEqual(['Pair', 'Pair', 'Pair']);
  });

  it('splits a tied pot and gives the odd chip left of the dealer', () => {
    const order = [1, 2, 0];
    const deck = riggedDeck(
      order,
      { 0: ['2c', '3d'], 1: ['4c', '5d'], 2: ['6c', '7d'] },
      ['As', 'Ks', 'Qd', 'Jc', 'Th'],
    );
    const hand = new PokerHand({ handId: 'h', handNumber: 1, players: players(1000, 1000, 1000), dealerSeat: 0, smallBlind: 5, bigBlind: 10, deck });
    hand.start();
    hand.act(0, { type: 'FOLD' });
    hand.act(1, { type: 'RAISE', amount: 25 }); // SB raises to 25: 15 more
    hand.act(2, { type: 'CALL' });
    // Pot 50 + seat0 folded nothing → check down
    while (!hand.isFinished) hand.act(hand.turnSeat!, { type: 'CHECK' });
    const res = hand.result!;
    expect(res.awards[0].winners.map((w) => w.amount).sort((a, b) => a - b)).toEqual([25, 25]);
  });

  it('timeout action checks when free, folds otherwise', () => {
    const hand = new PokerHand({ handId: 'h', handNumber: 1, players: players(1000, 1000), dealerSeat: 0, smallBlind: 5, bigBlind: 10 });
    hand.start();
    expect(hand.timeoutAction(0)).toEqual({ type: 'FOLD' });
    hand.act(0, { type: 'CALL' });
    expect(hand.timeoutAction(1)).toEqual({ type: 'CHECK' });
  });

  it('conserves chips over many random hands', () => {
    for (let i = 0; i < 300; i++) {
      const n = 2 + (i % 8);
      const stacks = Array.from({ length: n }, (_, k) => 50 + ((i * 37 + k * 91) % 900));
      const hand = new PokerHand({ handId: `h${i}`, handNumber: i, players: players(...stacks), dealerSeat: i % n, smallBlind: 5, bigBlind: 10 });
      hand.start();
      let guard = 0;
      while (!hand.isFinished) {
        const seat = hand.turnSeat!;
        const legal = hand.legalActions(seat)!;
        const roll = (i * 13 + guard * 7) % 10;
        if (roll < 1) hand.act(seat, { type: 'FOLD' });
        else if (roll < 3 && legal.raiseKind) hand.act(seat, { type: legal.raiseKind, amount: legal.minRaiseTo });
        else if (roll < 4 && legal.canAllIn) hand.act(seat, { type: 'ALL_IN' });
        else if (legal.canCheck) hand.act(seat, { type: 'CHECK' });
        else hand.act(seat, { type: 'CALL' });
        if (++guard > 500) throw new Error('hand did not terminate');
      }
      const total = [...hand.finalStacks().values()].reduce((a, b) => a + b, 0);
      expect(total).toBe(stacks.reduce((a, b) => a + b, 0));
      expect(hand.result!.deltas.reduce((s, d) => s + d.delta, 0)).toBe(0);
    }
  });
});

describe('pots', () => {
  it('builds main and side pots with folded dead money', () => {
    const pots = computePots([
      { seat: 0, committed: 50, folded: false },
      { seat: 1, committed: 200, folded: false },
      { seat: 2, committed: 200, folded: false },
      { seat: 3, committed: 100, folded: true },
    ]);
    expect(pots).toEqual([
      { amount: 200, eligibleSeats: [0, 1, 2] },
      { amount: 350, eligibleSeats: [1, 2] },
    ]);
  });

  it('splits odd chips in order', () => {
    const s = splitPot(101, [2, 5], [3, 5, 0, 2]);
    expect(s.get(5)).toBe(51);
    expect(s.get(2)).toBe(50);
  });
});
