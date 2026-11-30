import { randomInt } from 'node:crypto';
import type { Card } from '../../contracts/game.contracts.js';

export const RANKS = '23456789TJQKA';
export const SUITS = 'cdhs';

/** 2 -> 2 ... A -> 14 */
export function rankValue(card: Card): number {
  const idx = RANKS.indexOf(card[0]);
  if (idx < 0 || card.length !== 2 || !SUITS.includes(card[1])) {
    throw new Error(`Invalid card: ${card}`);
  }
  return idx + 2;
}

export function suitOf(card: Card): string {
  return card[1];
}

export function freshDeck(): Card[] {
  const deck: Card[] = [];
  for (const s of SUITS) for (const r of RANKS) deck.push(r + s);
  return deck;
}

/**
 * Unbiased Fisher–Yates using the OS CSPRNG (crypto.randomInt is rejection-
 * sampled, so there is no modulo bias). Never use Math.random() for decks.
 */
export function secureShuffle(cards: Card[]): Card[] {
  const deck = cards.slice();
  for (let i = deck.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

export function shuffledDeck(): Card[] {
  return secureShuffle(freshDeck());
}
