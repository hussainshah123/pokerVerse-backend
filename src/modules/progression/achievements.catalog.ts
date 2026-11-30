import type { AchievementCategory, RewardBundle } from '../../contracts/progression.contracts.js';

/** Counters achievements read. Kept by ProgressionService. */
export interface AchievementMetrics {
  handsPlayed: number;
  handsWon: number;
  showdownsWon: number;
  allInsWon: number;
  playersBusted: number;
  daysPlayed: number;
  level: number;
  clubJoined: number;
  /** Showdown pots won per hand name ("Flush", "Royal Flush", ...). */
  winsByHand: Record<string, number>;
}

export interface AchievementDef {
  id: string;
  title: string;
  description: string;
  criteria: string;
  category: AchievementCategory;
  target: number;
  reward: RewardBundle;
  /** Next achievement in the same chain. */
  next?: string;
  metric(m: AchievementMetrics): number;
}

const chips = (n: number, ...cosmetics: string[]): RewardBundle => ({ chips: n, cosmetics });
const wins = (m: AchievementMetrics, ...names: string[]) => names.reduce((s, n) => s + (m.winsByHand[n] ?? 0), 0);

export const ACHIEVEMENTS: AchievementDef[] = [
  { id: 'FIRST_HAND', title: 'First Hand', description: 'Play your first hand.', criteria: 'Be dealt into 1 hand at any table.', category: 'PLAY', target: 1, reward: chips(500), next: 'HANDS_100', metric: (m) => m.handsPlayed },
  { id: 'HANDS_100', title: 'Regular', description: 'Play 100 hands.', criteria: 'Be dealt into 100 hands.', category: 'PLAY', target: 100, reward: chips(5_000), next: 'HANDS_1000', metric: (m) => m.handsPlayed },
  { id: 'HANDS_1000', title: 'Grinder', description: 'Play 1,000 hands.', criteria: 'Be dealt into 1,000 hands.', category: 'PLAY', target: 1_000, reward: chips(25_000, 'cardback_flames'), metric: (m) => m.handsPlayed },
  { id: 'FIRST_WIN', title: 'First Win', description: 'Win your first pot.', criteria: 'Finish 1 hand with more chips than you started.', category: 'WINNING', target: 1, reward: chips(1_000), next: 'POTS_10', metric: (m) => m.handsWon },
  { id: 'POTS_10', title: 'Pot Taker', description: 'Win 10 pots.', criteria: 'Win 10 hands.', category: 'WINNING', target: 10, reward: chips(3_000), next: 'POTS_100', metric: (m) => m.handsWon },
  { id: 'POTS_100', title: 'Pot Collector', description: 'Win 100 pots.', criteria: 'Win 100 hands.', category: 'WINNING', target: 100, reward: chips(15_000, 'chip_obsidian'), metric: (m) => m.handsWon },
  { id: 'SHOWDOWN_25', title: 'Show Me', description: 'Win 25 showdowns.', criteria: 'Win 25 pots at showdown.', category: 'WINNING', target: 25, reward: chips(8_000), metric: (m) => m.showdownsWon },
  { id: 'WIN_STRAIGHT', title: 'Straight Shooter', description: 'Win with a Straight.', criteria: 'Win a showdown pot holding a Straight.', category: 'HANDS', target: 1, reward: chips(1_500), next: 'WIN_FLUSH', metric: (m) => wins(m, 'Straight') },
  { id: 'WIN_FLUSH', title: 'Flush Royale', description: 'Win with a Flush.', criteria: 'Win a showdown pot holding a Flush.', category: 'HANDS', target: 1, reward: chips(2_000), next: 'WIN_FULL_HOUSE', metric: (m) => wins(m, 'Flush') },
  { id: 'WIN_FULL_HOUSE', title: 'Full House', description: 'Win with a Full House.', criteria: 'Win a showdown pot holding a Full House.', category: 'HANDS', target: 1, reward: chips(3_000), next: 'WIN_QUADS', metric: (m) => wins(m, 'Full House') },
  { id: 'WIN_QUADS', title: 'Four of a Kind', description: 'Win with Four of a Kind.', criteria: 'Win a showdown pot holding Four of a Kind.', category: 'HANDS', target: 1, reward: chips(7_500), next: 'WIN_STRAIGHT_FLUSH', metric: (m) => wins(m, 'Four of a Kind') },
  { id: 'WIN_STRAIGHT_FLUSH', title: 'Straight Flush', description: 'Win with a Straight Flush.', criteria: 'Win a showdown pot holding a Straight Flush (a Royal Flush counts).', category: 'HANDS', target: 1, reward: chips(20_000), next: 'WIN_ROYAL_FLUSH', metric: (m) => wins(m, 'Straight Flush', 'Royal Flush') },
  { id: 'WIN_ROYAL_FLUSH', title: 'Royalty', description: 'Win with a Royal Flush.', criteria: 'Win a showdown pot holding A-K-Q-J-T suited.', category: 'HANDS', target: 1, reward: chips(50_000, 'frame_royal'), metric: (m) => wins(m, 'Royal Flush') },
  { id: 'BUST_PLAYER', title: 'Knockout', description: 'Bust a player.', criteria: 'Win a hand in which an opponent loses their last chip.', category: 'WINNING', target: 1, reward: chips(2_000), metric: (m) => m.playersBusted },
  { id: 'ALL_IN_WIN', title: 'All In!', description: 'Win an all-in.', criteria: 'Win a hand in which you went all-in.', category: 'WINNING', target: 1, reward: chips(2_500), metric: (m) => m.allInsWon },
  { id: 'PLAY_7_DAYS', title: 'Dedicated', description: 'Play on 7 different days.', criteria: 'Play at least one hand on 7 different UTC days.', category: 'MILESTONE', target: 7, reward: chips(7_000, 'avatar_phoenix'), metric: (m) => m.daysPlayed },
  { id: 'LEVEL_10', title: 'Rising Star', description: 'Reach level 10.', criteria: 'Reach player level 10.', category: 'MILESTONE', target: 10, reward: chips(10_000), metric: (m) => m.level },
  { id: 'JOIN_CLUB', title: 'Club Member', description: 'Join a club.', criteria: 'Become a member of any club.', category: 'SOCIAL', target: 1, reward: chips(1_000), metric: (m) => m.clubJoined },
];

export const ACHIEVEMENT_BY_ID = new Map(ACHIEVEMENTS.map((a) => [a.id, a]));
