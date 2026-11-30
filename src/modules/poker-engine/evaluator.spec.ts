import { freshDeck, secureShuffle } from './cards.js';
import { evaluateBest, evaluateFive, HandCategory } from './evaluator.js';

const h = (s: string) => s.split(' ');

describe('evaluator', () => {
  it.each([
    ['As Ks Qs Js Ts', HandCategory.StraightFlush, 'Royal Flush'],
    ['9h 8h 7h 6h 5h', HandCategory.StraightFlush, 'Straight Flush'],
    ['Qc Qd Qh Qs 2c', HandCategory.FourOfAKind, 'Four of a Kind'],
    ['Kc Kd Kh 3s 3c', HandCategory.FullHouse, 'Full House'],
    ['Ad 9d 7d 4d 2d', HandCategory.Flush, 'Flush'],
    ['Tc 9d 8h 7s 6c', HandCategory.Straight, 'Straight'],
    ['7c 7d 7h Ks 2c', HandCategory.ThreeOfAKind, 'Three of a Kind'],
    ['Jc Jd 4h 4s Ac', HandCategory.TwoPair, 'Two Pair'],
    ['Tc Td 8h 4s 2c', HandCategory.Pair, 'Pair'],
    ['Ac Jd 8h 4s 2c', HandCategory.HighCard, 'High Card'],
  ])('classifies %s', (cards, category, name) => {
    const v = evaluateFive(h(cards));
    expect(v.category).toBe(category);
    expect(v.name).toBe(name);
  });

  it('treats A-2-3-4-5 as the lowest straight', () => {
    const wheel = evaluateFive(h('Ac 2d 3h 4s 5c'));
    const six = evaluateFive(h('2c 3d 4h 5s 6c'));
    expect(wheel.category).toBe(HandCategory.Straight);
    expect(wheel.ranks).toEqual([5]);
    expect(six.score).toBeGreaterThan(wheel.score);
  });

  it('steel wheel is a straight flush, not royal', () => {
    expect(evaluateFive(h('Ah 2h 3h 4h 5h')).name).toBe('Straight Flush');
  });

  it('does not wrap K-A-2', () => {
    expect(evaluateFive(h('Kc Ad 2h 3s 4c')).category).toBe(HandCategory.HighCard);
  });

  it('compares kickers', () => {
    const a = evaluateFive(h('Ac Ad Kh 9s 2c'));
    const b = evaluateFive(h('As Ah Qh Js Tc'));
    expect(a.score).toBeGreaterThan(b.score);
    const tp1 = evaluateFive(h('Kc Kd 5h 5s 9c'));
    const tp2 = evaluateFive(h('Kh Ks 5c 5d 8c'));
    expect(tp1.score).toBeGreaterThan(tp2.score);
  });

  it('ranks categories in order', () => {
    const order = [
      'Ac Jd 8h 4s 2c',
      'Tc Td 8h 4s 2c',
      'Jc Jd 4h 4s Ac',
      '7c 7d 7h Ks 2c',
      'Tc 9d 8h 7s 6c',
      'Ad 9d 7d 4d 2d',
      'Kc Kd Kh 3s 3c',
      'Qc Qd Qh Qs 2c',
      '9h 8h 7h 6h 5h',
    ].map((c) => evaluateFive(h(c)).score);
    for (let i = 1; i < order.length; i++) expect(order[i]).toBeGreaterThan(order[i - 1]);
  });

  it('picks the best five of seven', () => {
    const v = evaluateBest(h('2c 7d Ah Kh Qh Jh Th'));
    expect(v.name).toBe('Royal Flush');
    expect(new Set(v.bestFive)).toEqual(new Set(h('Ah Kh Qh Jh Th')));
  });

  it('detects board-playing ties', () => {
    const board = h('As Ks Qd Jc Th');
    const a = evaluateBest([...h('2c 3d'), ...board]);
    const b = evaluateBest([...h('4h 5h'), ...board]);
    expect(a.score).toBe(b.score);
  });

  it('flush beats straight in seven cards', () => {
    expect(evaluateBest(h('9c 8c 7d 6c 5h 2c Kc')).category).toBe(HandCategory.Flush);
  });

  it('rejects duplicate cards', () => {
    expect(() => evaluateBest(h('As As Kd Qc Jh'))).toThrow();
  });
});

describe('secureShuffle', () => {
  it('returns a permutation of 52 unique cards', () => {
    const d = secureShuffle(freshDeck());
    expect(d).toHaveLength(52);
    expect(new Set(d).size).toBe(52);
  });
});
