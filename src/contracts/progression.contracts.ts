/**
 * PokerVerse progression, economy, matchmaking, tournament and ops contracts (v1).
 *
 * Companion to `game.contracts.ts`. The mobile app keeps a byte-identical copy
 * at `zyng/src/types/progression.contracts.ts`; run `npm run contracts:sync`
 * in the backend after changing it.
 *
 * Self-contained on purpose (no imports): types + plain constants only.
 * All chip amounts are integers of virtual chips with no cash value.
 */

export const PROGRESSION_CONTRACT_VERSION = 1;

// ------------------------------------------------------------ socket events --

/** Extra client -> server events (ack: `Ack` from game.contracts). */
export const ExtraClientEvents = {
  /** Watch a table read-only. Payload: TableSpectatePayload. Ack data: SnapshotPayload-like `{ spectators }`. */
  TableSpectate: 'table:spectate',
  TableUnspectate: 'table:unspectate',
  /** TableSitOutPayload. nextHand=true sits out after the current hand. */
  TableSitOut: 'table:sitout',
  /** TableIdPayload. */
  TableSitIn: 'table:sitin',
  /** TableSettingsPayload (auto-rebuy / top-up). */
  TableSettings: 'table:settings',
  /** TableAddChipsPayload. Ack data: AddChipsResult. */
  TableAddChips: 'table:addchips',
  /** Private rooms (host only unless noted). */
  RoomStart: 'room:start',
  RoomUpdate: 'room:update',
  RoomKick: 'room:kick',
  /** Any seated player. */
  RoomReady: 'room:ready',
} as const;

/**
 * Extra server -> client events. All are user-level events wrapped in the
 * usual `GameEvent` envelope with `tableId: ''`, `sequence: 0`, `private: true`.
 */
export const ExtraServerEvents = {
  LevelUp: 'progress:levelup',
  AchievementUnlocked: 'progress:achievement',
  MissionCompleted: 'mission:completed',
  SeasonTierReached: 'season:tier',
  TournamentStarted: 'tournament:started',
  TournamentLevel: 'tournament:level',
  TournamentEliminated: 'tournament:eliminated',
  TournamentFinished: 'tournament:finished',
  TournamentCancelled: 'tournament:cancelled',
  TournamentSeat: 'tournament:seat',
  TournamentStandings: 'tournament:standings',
  /** Table event (sequenced): a seat's stack changed between hands (top-up / add chips). */
  PlayerStack: 'player:stack',
  /** User event: a new announcement was published. */
  NewsNew: 'news:new',
  /** User event: CosmeticUnlockedPayload. */
  CosmeticUnlocked: 'cosmetic:unlocked',
} as const;

// ------------------------------------------------------------ table runtime --

export interface TableIdPayload {
  tableId: string;
}
export interface TableSitOutPayload {
  tableId: string;
  nextHand: boolean;
}
export interface TableSettingsPayload {
  tableId: string;
  autoRebuy: boolean;
  /** Top up to this stack between hands (clamped to the table's buy-in range). */
  autoTopUpTo?: number;
}
export interface TableAddChipsPayload {
  tableId: string;
  amount: number;
}
/** Chips added now, or queued until the current hand ends. */
export interface AddChipsResult {
  added: number;
  queued: number;
}
export interface PlayerStackPayload {
  seat: number;
  userId: string;
  stack: number;
  added: number;
}
/** table:leave ack data. */
export interface TableLeaveResult {
  foldedCurrentHand: boolean;
  /** Chips returned to the wallet now. */
  cashedOut: number;
  /** In a hand: chips return to the wallet when it settles. */
  cashOutPending: boolean;
}

export interface RoomUpdatePayload {
  tableId: string;
  smallBlind?: number;
  /** Must be >= players seated. */
  maxSeats?: 2 | 6 | 9;
  /** 4–8 digits, or null to remove the PIN. */
  pin?: string | null;
  /** 10–60. */
  turnSeconds?: number;
}
export interface RoomKickPayload {
  tableId: string;
  userId: string;
}
export interface RoomReadyPayload {
  tableId: string;
  ready: boolean;
}

/** Reactions that need an emote pack (others are free). Server-checked. */
export const REACTION_PACKS: Record<string, string> = {
  FIRE: 'emotes_party',
  SHOCK: 'emotes_party',
  ROSE: 'emotes_party',
  BLUFF: 'emotes_season',
  LUCKY: 'emotes_season',
  ALL_IN: 'emotes_vip',
};

// ------------------------------------------------------------ hand replay ----

export type ReplayStep =
  | { type: 'BLINDS'; at: number; smallBlind: { seat: number; amount: number } | null; bigBlind: { seat: number; amount: number } }
  | { type: 'ACTION'; at: number; seat: number; street: 'PREFLOP' | 'FLOP' | 'TURN' | 'RIVER'; action: string; amount: number; timedOut: boolean }
  | { type: 'STREET'; at: number; street: 'FLOP' | 'TURN' | 'RIVER'; cards: string[] }
  | { type: 'SHOWDOWN'; at: number; seat: number; cards: string[]; handName: string }
  | { type: 'AWARD'; at: number; potIndex: number; amount: number; winners: { seat: number; amount: number }[]; handName: string | null };

/** GET /v1/hands/:handId/replay (participants only; 403 otherwise). */
export interface HandReplayResponse {
  handId: string;
  tableId: string;
  tableName: string;
  kind: string;
  handNumber: number;
  smallBlind: number;
  bigBlind: number;
  dealerSeat: number;
  smallBlindSeat: number | null;
  bigBlindSeat: number;
  startedAt: number;
  finishedAt: number;
  mySeat: number;
  players: {
    seat: number;
    userId: string;
    username: string;
    isBot: boolean;
    startStack: number;
    endStack: number;
    /** Your own cards, and cards shown at showdown; null otherwise. */
    holeCards: string[] | null;
  }[];
  steps: ReplayStep[];
}

// ------------------------------------------------------------ lobby ----------

/**
 * Stand-in for `TableSummary` from game.contracts (this file has no imports so
 * it can be copied as-is); the server always sends a full TableSummary.
 */
export interface TableSummaryRef {
  tableId: string;
  name: string;
  kind: string;
  maxSeats: number;
  seated: number;
  smallBlind: number;
  bigBlind: number;
  minBuyIn: number;
  maxBuyIn: number;
  status: string;
  spectators?: number;
  requiresPin?: boolean;
  stakes?: StakeBand;
  hostUserId?: string;
  waitingForHost?: boolean;
  /** Host only. */
  roomCode?: string;
  /** Admin-chosen look: TableDesign from game.contracts. */
  design?: { preset?: string; shape?: string; feltColor?: string; railColor?: string; trim?: string };
}

export interface TableDetailsResponse {
  /** TableSummary from game.contracts (with stakes / spectators / requiresPin). */
  table: TableSummaryRef;
  players: { seat: number; userId: string; username: string; avatar: string; level: number | null; country: string | null; stack: number; isBot: boolean; status: string }[];
  spectators: number;
  /** Last 30 minutes. */
  recent: { hands: number; avgPot: number; handsPerHour: number; playersPerFlopPct: number };
  minBuyIn: number;
  maxBuyIn: number;
  requiresPin: boolean;
  affordability: { balance: number; canAfford: boolean; shortfall: number };
  canJoin: boolean;
  canWatch: boolean;
  /** Why canJoin is false (TABLE_FULL, INSUFFICIENT_CHIPS, PIN_REQUIRED, TOURNAMENT_SEATS_ASSIGNED, KICKED, ALREADY_SEATED). */
  joinBlockedReason: string | null;
}

/** POST /v1/tables/quick-play response. */
export interface QuickPlayResponse {
  tableId: string;
  /** Why this table was picked, e.g. "Best match for your bankroll", "Your friends are here". */
  reason: string;
}

export type NewsCategory = 'NEWS' | 'EVENT' | 'UPDATE' | 'MAINTENANCE';

export interface NewsItem {
  id: string;
  title: string;
  /** Markdown-lite: **bold**, *italic*, [links](https://...), line breaks. */
  body: string;
  category: NewsCategory;
  imageKey: string | null;
  pinned: boolean;
  publishedAt: number;
  expiresAt: number | null;
  read: boolean;
}

/** GET /v1/news?limit=&cursor= */
export interface NewsListResponse {
  items: NewsItem[];
  nextCursor: string | null;
  unreadCount: number;
}

/** POST /v1/admin/news, PATCH /v1/admin/news/:id (x-admin-key). */
export interface NewsUpsertRequest {
  title: string;
  body: string;
  category: NewsCategory;
  imageKey?: string | null;
  pinned?: boolean;
  publishedAt?: number;
  expiresAt?: number | null;
}

export interface StakeTierSummary {
  tier: StakeBand;
  smallBlindRange: [number, number];
  bigBlindRange: [number, number];
  minBuyIn: number;
  tables: number;
  playersSeated: number;
  affordable: boolean;
}

/** GET /v1/lobby/home */
export interface LobbyHomeResponse {
  balance: WalletBalance;
  vip: { active: boolean; expiresAt: number | null };
  level: { level: number; xp: number; xpIntoLevel: number; xpForNext: number };
  dailyReward: { available: boolean; amount: number; nextAt: number | null; streakDay: number; ladder: number[]; resetsAt: number | null };
  /** Busiest tables (+ staff picks), max 5. TableSummary & { staffPick }. */
  featuredTables: (TableSummaryRef & { staffPick: boolean })[];
  /** By bankroll comfort, usual table size, friends seated first. */
  recommendedTables: TableSummaryRef[];
  activeEvents: { id: string; title: string; endsAt: number }[];
  news: NewsItem[];
  unreadNewsCount: number;
  stakeTiers: StakeTierSummary[];
  canAffordCheapestTable: boolean;
}

export type ExtraServerEventName = (typeof ExtraServerEvents)[keyof typeof ExtraServerEvents];

// ------------------------------------------------------------ rewards -------

export interface RewardBundle {
  chips: number;
  /** Cosmetic item ids granted (see CosmeticItem.id). */
  cosmetics: string[];
}

export interface WalletBalance {
  balance: number;
  version: number;
}

/** Response of every POST .../claim endpoint. Claims are idempotent. */
export interface ClaimResponse {
  granted: RewardBundle;
  /** true when this reward had already been claimed (nothing new granted). */
  duplicate: boolean;
  wallet: WalletBalance;
}

// ------------------------------------------------------------ progression ---

export interface PlayerStats {
  handsPlayed: number;
  handsWon: number;
  biggestPot: number;
  showdownsWon: number;
  allInsWon: number;
  playersBusted: number;
  daysPlayed: number;
}

/** GET /v1/progression/me */
export interface ProgressionResponse {
  level: number;
  /** Lifetime XP. */
  xp: number;
  xpIntoLevel: number;
  /** XP needed from the start of this level to the next (0 at max level). */
  xpForNext: number;
  maxLevel: number;
  stats: PlayerStats;
  /** Chips the next level-up grants. */
  nextLevelReward: RewardBundle;
}

/** progress:levelup */
export interface LevelUpPayload {
  level: number;
  previousLevel: number;
  xp: number;
  reward: RewardBundle;
}

export interface AchievementView {
  id: string;
  title: string;
  description: string;
  target: number;
  progress: number;
  unlocked: boolean;
  unlockedAt: number | null;
  claimed: boolean;
  reward: RewardBundle;
}

/** GET /v1/progression/achievements */
export interface AchievementsResponse {
  items: AchievementView[];
}

/** progress:achievement */
export interface AchievementUnlockedPayload {
  achievement: AchievementView;
}

export type AchievementCategory = 'PLAY' | 'WINNING' | 'HANDS' | 'SOCIAL' | 'MILESTONE';
/** Rarity tier from how many players unlocked it: COMMON > 50 %, RARE > 15 %, EPIC > 3 %, else LEGENDARY. */
export type AchievementRarity = 'COMMON' | 'RARE' | 'EPIC' | 'LEGENDARY';

/** GET /v1/progression/achievements/:id */
export interface AchievementDetail extends AchievementView {
  category: AchievementCategory;
  rarity: AchievementRarity;
  /** % of players with progress who unlocked it (0–100, one decimal). */
  unlockedPercent: number;
  criteria: string;
  claimedAt: number | null;
  /** Next achievement in the same chain (e.g. Win 10 pots -> Win 100 pots). */
  next: { id: string; title: string; target: number } | null;
}

export type XpSource = 'HAND' | 'WIN' | 'MISSION' | 'ACHIEVEMENT' | 'DAILY' | 'TOURNAMENT';

export interface XpGain {
  source: XpSource;
  amount: number;
  at: number;
}

export interface LevelStep {
  level: number;
  /** Lifetime XP needed to reach this level. */
  xpRequired: number;
  /** XP from the previous level to this one. */
  xpFromPrevious: number;
  reward: RewardBundle;
}

/** GET /v1/progression/levels: the next 10 levels and the last 20 XP gains. */
export interface LevelsResponse {
  level: number;
  xp: number;
  maxLevel: number;
  next: LevelStep[];
  recentXp: XpGain[];
}

export type GameModeKey = 'CASH' | 'PRIVATE' | 'PRACTICE' | 'TOURNAMENT';

/** GET /v1/progression/stats (mine), GET /v1/players/:userId/stats (403 code STATS_PRIVATE when hidden). */
export interface DetailedStatsResponse {
  userId: string;
  username: string;
  handsPlayed: number;
  handsWon: number;
  /** Hands won / played, percent with one decimal. */
  winRate: number;
  showdownsSeen: number;
  showdownsWon: number;
  /** Biggest pot won at a cash/private table. */
  biggestPotWon: number;
  /** Cash + private tables only. */
  totalChipsWon: number;
  totalChipsLost: number;
  allInsTotal: number;
  allInsWon: number;
  /** Voluntarily put chips in preflop, percent of hands (one decimal). */
  vpip: number;
  /** Preflop raise, percent of hands (one decimal). */
  pfr: number;
  /** Hand category this player won most showdowns with. */
  favoriteHand: string | null;
  bestHandEver: { name: string; cards: string[]; at: number } | null;
  byMode: Record<GameModeKey, { hands: number; won: number }>;
  tournaments: { played: number; won: number; top3: number };
  /** Oldest first, 30 entries (UTC days), including days with no play. */
  last30Days: { date: string; hands: number; net: number }[];
}

// ------------------------------------------------------------ missions ------

export type MissionPeriod = 'DAILY' | 'WEEKLY';

export interface MissionView {
  /** Stable per user + period, e.g. "D2026-11-30:PLAY_HANDS". Use it to claim. */
  instanceId: string;
  templateId: string;
  period: MissionPeriod;
  title: string;
  description: string;
  target: number;
  progress: number;
  completed: boolean;
  claimed: boolean;
  reward: RewardBundle;
  /** Season XP granted with the claim. */
  seasonXp: number;
  /** The extra daily mission shown to active VIPs. */
  vipOnly: boolean;
  /** Epoch ms when this mission rotates out. */
  endsAt: number;
}

/** GET /v1/missions */
export interface MissionsResponse {
  daily: MissionView[];
  weekly: MissionView[];
  dailyResetsAt: number;
  weeklyResetsAt: number;
  vip: boolean;
}

/** mission:completed */
export interface MissionCompletedPayload {
  mission: MissionView;
}

// ------------------------------------------------------------ daily streak --

export interface DailyStreakInfo {
  /** Day of the streak the NEXT claim pays (1..7). */
  streakDay: number;
  /** Chips per day, index 0 = day 1. */
  ladder: number[];
  /** What the next claim pays. */
  nextAmount: number;
  /** Epoch ms after which an unclaimed streak resets to day 1 (null = no streak running). */
  resetsAt: number | null;
}

/** POST /v1/rewards/daily/claim (existing fields + streak fields). */
export interface DailyClaimResponse {
  amount: number;
  balance: number;
  /** Day of the streak this claim paid. */
  streakDay: number;
  ladder: number[];
  /** Amount the next claim (in 24 h) will pay if the streak is kept. */
  nextAmount: number;
  nextAt: number;
}

// ------------------------------------------------------------ leaderboards --

export type LeaderboardBoard = 'CHIPS_WON' | 'HANDS_WON' | 'LEVEL';
export type LeaderboardPeriod = 'DAILY' | 'WEEKLY' | 'ALL_TIME';

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  /** Public player id (accounts), when set. */
  playerId?: string;
  country?: string | null;
  username: string;
  avatar: string;
  level: number;
  value: number;
}

/** GET /v1/leaderboards?board=&period= */
export interface LeaderboardResponse {
  board: LeaderboardBoard;
  period: LeaderboardPeriod;
  /** "2026-11-30", "2026-W48" or "all". */
  periodKey: string;
  /** Snapshot time (snapshots are recomputed at most every 60 s). */
  generatedAt: number;
  entries: LeaderboardEntry[];
  /** The caller's row, also when outside the top 100; null when unranked or hidden. */
  me: LeaderboardEntry | null;
}

// ------------------------------------------------------------ season pass ---

export type SeasonTrack = 'FREE' | 'PREMIUM';

export interface SeasonTierView {
  tier: number;
  /** Cumulative season XP needed to reach this tier. */
  xpRequired: number;
  free: { reward: RewardBundle; claimed: boolean; claimable: boolean };
  premium: { reward: RewardBundle; claimed: boolean; claimable: boolean };
}

/** GET /v1/season */
export interface SeasonResponse {
  seasonId: string;
  name: string;
  startsAt: number;
  endsAt: number;
  xp: number;
  tier: number;
  maxTier: number;
  /** Premium track unlocks with an active VIP subscription. */
  premiumUnlocked: boolean;
  tiers: SeasonTierView[];
}

/** POST /v1/season/claim */
export interface SeasonClaimRequest {
  tier: number;
  track: SeasonTrack;
}

export interface SeasonTierPayload {
  seasonId: string;
  tier: number;
}

// ------------------------------------------------------------ cosmetics -----

export type CosmeticCategory = 'AVATAR' | 'AVATAR_FRAME' | 'TABLE_THEME' | 'CARD_BACK' | 'CHIP_SKIN' | 'EMOTE_PACK';
/** @deprecated alias kept for older app builds. */
export type CosmeticSlot = CosmeticCategory;
export type CosmeticSource = 'DEFAULT' | 'LEVEL' | 'ACHIEVEMENT' | 'MISSION' | 'SEASON' | 'EVENT' | 'VIP' | 'STORE';
export type CosmeticRarity = 'COMMON' | 'RARE' | 'EPIC' | 'LEGENDARY';

/** Machine-readable unlock rule, e.g. { kind: 'LEVEL', value: 10 }, { kind: 'ACHIEVEMENT', value: 'WIN_ROYAL_FLUSH' }. */
export interface CosmeticRequirement {
  kind: CosmeticSource;
  value: string | number | null;
}

export interface CosmeticItem {
  id: string;
  category: CosmeticCategory;
  name: string;
  description: string;
  rarity: CosmeticRarity;
  source: CosmeticSource;
  /** Human-readable "how to unlock". */
  unlockRequirement: string;
  requirement: CosmeticRequirement;
  /** Usable only while VIP is active (stays owned; falls back to the default when VIP lapses). */
  vipExclusive: boolean;
  /** Asset key for the app's preview image/animation. */
  previewKey: string;
  /** TABLE_THEME only. */
  theme?: { felt: string; rail: string; emblem: string };
  /** AVATAR only: the profile avatar id this item unlocks (accounts avatar catalog). */
  avatarId?: string;
}

/** Catalog item + this player's state. */
export interface CosmeticItemView extends CosmeticItem {
  owned: boolean;
  equipped: boolean;
  ownedAt: number | null;
  /** Owned but VIP-exclusive while VIP is inactive. */
  locked: boolean;
}

/** GET /v1/cosmetics?category= */
export interface CosmeticsResponse {
  items: CosmeticItemView[];
  /** Effective equipped item per category (defaults when nothing / a VIP item while not VIP). */
  equipped: Record<CosmeticCategory, string | null>;
}

/** GET /v1/cosmetics/:id */
export type CosmeticDetailResponse = CosmeticItemView;

/** POST /v1/cosmetics/equip. `{ itemId }` equips; `{ category, itemId: null }` resets that category to its default. */
export interface EquipCosmeticRequest {
  itemId: string | null;
  category?: CosmeticCategory;
}

/** cosmetic:unlocked user event. */
export interface CosmeticUnlockedPayload {
  item: CosmeticItem;
  source: CosmeticSource;
}

// ------------------------------------------------------------ live events ---

export interface LiveEventEffects {
  /** Multiplies hand XP (e.g. 2 = double XP). */
  xpMultiplier?: number;
  /** Multiplies mission chip rewards. */
  missionChipMultiplier?: number;
  /** Extra chips for winning a pot with a Royal Flush. */
  royalFlushBonusChips?: number;
}

export interface LiveEvent {
  id: string;
  title: string;
  description: string;
  startsAt: number;
  endsAt: number;
  effects: LiveEventEffects;
}

/** GET /v1/events/active */
export interface ActiveEventsResponse {
  active: LiveEvent[];
  upcoming: LiveEvent[];
}

// ------------------------------------------------------------ tables --------

export type StakeBand = 'micro' | 'low' | 'mid' | 'high';

/** GET /v1/tables?stakes=micro|low|mid|high&seats=2|6|9 (both optional). */
export interface TableListQuery {
  stakes?: StakeBand;
  seats?: 2 | 6 | 9;
}

/** POST /v1/tables/quick-play */
export interface QuickPlayRequest {
  kind?: 'CASH' | 'PRACTICE';
  stakes?: StakeBand;
  seats?: 2 | 6 | 9;
}

/** POST /v1/tables/private */
export interface CreatePrivateTableRequest {
  name: string;
  smallBlind: number;
  maxSeats: 2 | 6 | 9;
  /** Optional 4–8 digit PIN required from players who were not invited. */
  pin?: string;
}

/** table:join payload with the optional access fields (superset of TableJoinPayload). */
export interface TableJoinAccessPayload {
  tableId: string;
  requestId: string;
  buyIn?: number;
  seat?: number;
  /** PIN of a private table (not needed by the owner or invited players). */
  pin?: string;
  /** Invite-link code; bypasses the PIN. */
  inviteCode?: string;
}

/** Error codes in `Ack.error` for table:join access checks. */
export type TableAccessError = 'PIN_REQUIRED' | 'WRONG_PIN' | 'PIN_LOCKED' | 'INVITE_INVALID' | 'TOURNAMENT_SEATS_ASSIGNED' | 'KICKED';

export interface TableSpectatePayload {
  tableId: string;
  pin?: string;
  inviteCode?: string;
}

/** POST /v1/tables/:id/invite-link */
export interface InviteLinkResponse {
  code: string;
  /** Deep link: pokerverse://join/<code> */
  url: string;
  tableId: string;
  expiresAt: number;
}

export interface TableBrief {
  tableId: string;
  name: string;
  kind: string;
  maxSeats: number;
  seated: number;
  smallBlind: number;
  bigBlind: number;
  minBuyIn: number;
  maxBuyIn: number;
}

/** GET /v1/invite-links/:code */
export interface InviteLinkPreview {
  code: string;
  expiresAt: number;
  createdBy: { userId: string; username: string };
  table: TableBrief;
}

/** POST /v1/invite-links/:code/accept: grants access (PIN bypass); then emit table:join. */
export interface InviteLinkAcceptResponse {
  tableId: string;
}

/** GET /v1/wallet/affordability */
export interface AffordabilityResponse {
  balance: number;
  cheapestBuyIn: number;
  canAffordCheapestTable: boolean;
  /** Chips missing for the cheapest table (0 when affordable). */
  shortfall: number;
  /** Chips owed after a refunded purchase; paid off by future rewards/purchases. */
  chipDebt: number;
  /** What the app can offer: claim the daily reward, play practice, open the store. */
  suggestions: ('DAILY_REWARD' | 'MISSIONS' | 'PRACTICE' | 'STORE')[];
}

/** Error body `code` for debits that fail (HTTP 400). */
export const INSUFFICIENT_CHIPS = 'INSUFFICIENT_CHIPS';

// ------------------------------------------------------------ tournaments ---

export type TournamentType = 'SIT_AND_GO' | 'SCHEDULED';
export type TournamentStatus =
  | 'UPCOMING'
  | 'REGISTRATION'
  | 'LATE_REGISTRATION'
  | 'RUNNING'
  | 'FINAL_TABLE'
  | 'COMPLETED'
  | 'CANCELLED';

export interface BlindLevel {
  level: number;
  smallBlind: number;
  bigBlind: number;
  ante: number;
  /** Level length (TIME mode). */
  minutes: number;
  /** A break: no hands are dealt for `minutes`. */
  isBreak?: boolean;
}

export interface TournamentPlacement {
  place: number;
  userId: string;
  username: string;
  prize: number;
}

export interface TournamentView {
  tournamentId: string;
  type: TournamentType;
  name: string;
  status: TournamentStatus;
  /** Entry fee in virtual chips (0 = freeroll). */
  buyIn: number;
  startingStack: number;
  maxPlayers: number;
  minPlayers: number;
  tableSize: 6 | 9;
  /** Players currently registered (incl. still playing / busted). */
  registered: number;
  /** Total entries incl. re-entries. */
  entries: number;
  playersRemaining: number;
  /** max(entries × buyIn, guarantee). Virtual chips only. */
  prizePool: number;
  /** House-funded minimum prize pool (0 = none). */
  guarantee: number;
  /** Percent per place for the current entry count, e.g. [50, 30, 20]. */
  payoutPercents: number[];
  registrationOpensAt: number | null;
  startsAt: number | null;
  /** Late registration stays open through this level. */
  lateRegLevels: number;
  reEntry: boolean;
  /** TIME: levels last `minutes`; HANDS: change every `handsPerLevel` hands (Sit & Go). */
  levelMode: 'TIME' | 'HANDS';
  handsPerLevel: number | null;
  blindLevels: BlindLevel[];
  /** 1-based index into blindLevels (0 = not started). */
  currentLevel: number;
  levelEndsAt: number | null;
  tableIds: string[];
  /** The caller's state. */
  registeredByMe: boolean;
  myTableId: string | null;
  canRegister: boolean;
  placements: TournamentPlacement[];
  startedAt: number | null;
  finishedAt: number | null;
}

/** GET /v1/tournaments?status=&type=, GET /v1/tournaments/me */
export interface TournamentListResponse {
  items: TournamentView[];
}

/** GET /v1/tournaments/:id/players */
export interface TournamentPlayersResponse {
  items: { userId: string; username: string; avatar: string; status: 'REGISTERED' | 'PLAYING' | 'ELIMINATED'; place: number | null }[];
}

/** GET /v1/tournaments/:id/standings (also pushed as tournament:standings, at most every 5 s). */
export interface TournamentStandings {
  tournamentId: string;
  status: TournamentStatus;
  playersRemaining: number;
  totalEntrants: number;
  averageStack: number;
  currentLevel: BlindLevel | null;
  levelEndsAt: number | null;
  chipCounts: { rank: number; userId: string; username: string; stack: number; tableId: string }[];
  eliminated: TournamentPlacement[];
}

/** GET /v1/tournaments/:id/results */
export interface TournamentResults {
  tournamentId: string;
  name: string;
  status: TournamentStatus;
  entries: number;
  prizePool: number;
  placements: TournamentPlacement[];
  finishedAt: number | null;
}

export interface TournamentStartedPayload {
  tournamentId: string;
  /** Your table (null if you are not playing). */
  tableId: string | null;
}
/** tournament:seat — open this table (start, balancing moves, table breaks). */
export interface TournamentSeatPayload {
  tournamentId: string;
  tableId: string;
  seat: number;
  reason: 'START' | 'LATE_REGISTRATION' | 'BALANCE' | 'TABLE_BROKEN' | 'FINAL_TABLE';
}
export interface TournamentLevelPayload {
  tournamentId: string;
  level: number;
  smallBlind: number;
  bigBlind: number;
  ante: number;
  isBreak: boolean;
  endsAt: number | null;
}
export interface TournamentEliminatedPayload {
  tournamentId: string;
  userId: string;
  place: number;
  prize: number;
}
export interface TournamentFinishedPayload {
  tournamentId: string;
  placements: TournamentPlacement[];
}
export interface TournamentCancelledPayload {
  tournamentId: string;
  reason: 'NOT_ENOUGH_PLAYERS';
  refunded: number;
}

// ------------------------------------------------------------ analytics -----

/** Allowed client analytics event names. */
export const CLIENT_ANALYTICS_EVENTS = [
  'app_open',
  'app_background',
  'screen_view',
  'tutorial_start',
  'tutorial_complete',
  'lobby_view',
  'table_open',
  'store_view',
  'store_product_tap',
  'purchase_start',
  'purchase_cancel',
  'mission_view',
  'season_view',
  'leaderboard_view',
  'tournament_view',
  'invite_link_share',
  'settings_change',
  'error_shown',
] as const;
export type ClientAnalyticsEventName = (typeof CLIENT_ANALYTICS_EVENTS)[number];

export interface AnalyticsEventInput {
  name: ClientAnalyticsEventName;
  /** Client epoch ms (clamped by the server). */
  ts?: number;
  /** Up to 20 flat properties; no personal data (emails, names, phone numbers are rejected). */
  props?: Record<string, string | number | boolean>;
}

/** POST /v1/analytics/events — up to 50 events per batch. */
export interface AnalyticsBatchRequest {
  events: AnalyticsEventInput[];
}

export interface AnalyticsBatchResponse {
  accepted: number;
}
