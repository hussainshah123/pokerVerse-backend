/**
 * PokerVerse shared real-time + REST contracts (v1).
 *
 * This file is the single source of truth for the wire format. The mobile app
 * keeps a byte-identical copy at `zyng/src/types/contracts.ts`; run
 * `npm run contracts:sync` in the backend after changing it.
 *
 * Keep it dependency-free (types + plain constants only).
 */

export const CONTRACT_VERSION = 1;

// ---------------------------------------------------------------- cards ----

/** Rank chars: 2-9, T, J, Q, K, A. Suit chars: c d h s. e.g. "As", "Td". */
export type Card = string;

// ---------------------------------------------------------------- table ----

export type ActionType = 'FOLD' | 'CHECK' | 'CALL' | 'BET' | 'RAISE' | 'ALL_IN';

export type TableStatus =
  | 'WAITING'
  | 'STARTING'
  | 'PREFLOP'
  | 'FLOP'
  | 'TURN'
  | 'RIVER'
  | 'SHOWDOWN'
  | 'FINISHED';

export type PlayerStatus =
  | 'WAITING' // seated, not dealt into current hand
  | 'ACTIVE'
  | 'FOLDED'
  | 'ALL_IN'
  | 'SITTING_OUT';

/** TOURNAMENT: Sit & Go / scheduled tournament table (tournament chips, no wallet buy-in). */
export type TableKind = 'CASH' | 'PRACTICE' | 'PRIVATE' | 'TOURNAMENT';

/** Table look, set by an admin on a table template. Every field is optional. */
export const TABLE_SHAPES = ['oval', 'stadium', 'octagon', 'hexagon', 'roundedRect'] as const;
export type TableShape = (typeof TABLE_SHAPES)[number];
export const TABLE_STYLE_PRESETS = ['emerald', 'midnight', 'gold', 'ruby', 'sapphire', 'teal', 'royal', 'onyx'] as const;
export type TableStylePreset = (typeof TABLE_STYLE_PRESETS)[number];
export const TABLE_TRIMS = ['gold', 'silver', 'rose'] as const;
export type TableTrim = (typeof TABLE_TRIMS)[number];
export interface TableDesign {
  /** Starting palette. If missing, the app picks one from the table name. */
  preset?: TableStylePreset;
  /** Overrides the preset's shape. */
  shape?: TableShape;
  /** Main felt colour `#RRGGBB`. The app builds the gradient from it. */
  feltColor?: string;
  /** Wooden rail colour `#RRGGBB`. */
  railColor?: string;
  /** Metal of the trim ring. */
  trim?: TableTrim;
}

export interface PublicPlayerState {
  seat: number;
  userId: string;
  username: string;
  avatar: string;
  stack: number;
  /** Chips put in during the current betting round. */
  betThisRound: number;
  /** Chips put in during the whole hand. */
  totalCommitted: number;
  status: PlayerStatus;
  hasCards: boolean;
  connected: boolean;
  isBot: boolean;
  lastAction: ActionType | 'SMALL_BLIND' | 'BIG_BLIND' | null;
  /** Equipped cosmetics + progression, visible to everyone (absent for bots). */
  frame?: string;
  cardBack?: string;
  level?: number;
  vip?: boolean;
  chipSkin?: string;
  /** Private room lobby: player pressed Ready. */
  ready?: boolean;
}

export interface PotView {
  amount: number;
  eligibleSeats: number[];
}

export interface PokerTableState {
  tableId: string;
  name: string;
  kind: TableKind;
  handId: string | null;
  handNumber: number;
  version: number;
  sequence: number;
  status: TableStatus;
  maxSeats: number;
  smallBlind: number;
  bigBlind: number;
  minBuyIn: number;
  maxBuyIn: number;
  dealerSeat: number | null;
  smallBlindSeat: number | null;
  bigBlindSeat: number | null;
  currentTurnSeat: number | null;
  /** Epoch ms (server clock) when the current turn times out. */
  turnDeadline: number | null;
  communityCards: Card[];
  /** Total chips in the middle (pots + current-round bets). */
  pot: number;
  pots: PotView[];
  currentBet: number;
  minRaiseTo: number;
  players: PublicPlayerState[];
  /** Private rooms: no hand is dealt until the host presses Start. */
  waitingForHost?: boolean;
  hostUserId?: string;
  /** Admin-chosen look. If missing, the app picks a style from the name. */
  design?: TableDesign;
}

export interface LegalActions {
  seat: number;
  canFold: boolean;
  canCheck: boolean;
  /** Chips needed to call (0 when check is possible). Capped by stack. */
  callAmount: number;
  /** BET when currentBet is 0, RAISE otherwise; null when not allowed. */
  raiseKind: 'BET' | 'RAISE' | null;
  /** "Raise to" totals for this round. */
  minRaiseTo: number;
  maxRaiseTo: number;
  canAllIn: boolean;
}

export interface ShowdownHand {
  seat: number;
  userId: string;
  cards: Card[];
  handName: string;
  bestFive: Card[];
}

export interface PotAward {
  potIndex: number;
  amount: number;
  winners: { seat: number; userId: string; amount: number }[];
  handName: string | null;
}

export interface HandResult {
  handId: string;
  handNumber: number;
  board: Card[];
  awards: PotAward[];
  showdown: ShowdownHand[];
  /** Net chips won/lost per seat for this hand. */
  deltas: { seat: number; userId: string; delta: number }[];
  wentToShowdown: boolean;
}

// ---------------------------------------------------------------- events ---

export interface GameEvent<T = unknown> {
  eventId: string;
  tableId: string;
  handId?: string;
  /**
   * Monotonic per-table sequence for PUBLIC events. Private (per-user) events
   * carry the current public sequence without incrementing it, and set
   * `private: true`, so they never create gaps.
   */
  sequence: number;
  private?: boolean;
  serverTimestamp: number;
  type: ServerEventName;
  payload: T;
}

export const ClientEvents = {
  TableJoin: 'table:join',
  TableLeave: 'table:leave',
  GameAction: 'game:action',
  GameReconnect: 'game:reconnect',
  ChatSend: 'chat:send',
  ReactionSend: 'reaction:send',
  /** Join the live lobby feed; server replies with lobby:update immediately and on every change. */
  LobbySubscribe: 'lobby:subscribe',
  LobbyUnsubscribe: 'lobby:unsubscribe',
  /** Ask another online player to play; ack data: { inviteId }. */
  InviteSend: 'invite:send',
  InviteRespond: 'invite:respond',
  InviteCancel: 'invite:cancel',
} as const;

export const ServerEvents = {
  TableSnapshot: 'table:snapshot',
  PlayerJoined: 'player:joined',
  PlayerLeft: 'player:left',
  GameStarted: 'game:started',
  CardsPrivate: 'cards:private',
  CardsCommunity: 'cards:community',
  GameTurn: 'game:turn',
  ActionAccepted: 'game:action:accepted',
  ActionRejected: 'game:action:rejected',
  PotUpdated: 'pot:updated',
  GameFinished: 'game:finished',
  WalletUpdated: 'wallet:updated',
  TableResync: 'table:resync',
  ChatMessage: 'chat:message',
  Reaction: 'reaction',
  Error: 'error:event',
  /** Live lobby: tables with seat counts + who is online. Not table-sequenced (tableId ''). */
  LobbyUpdate: 'lobby:update',
  /** Someone wants to play with you. */
  InviteReceived: 'invite:received',
  /** Sent to BOTH players when an invite is accepted/declined/expired/cancelled. */
  InviteResult: 'invite:result',
} as const;

export type ServerEventName = (typeof ServerEvents)[keyof typeof ServerEvents];

// client -> server payloads

export interface TableJoinPayload {
  tableId: string;
  requestId: string;
  buyIn?: number;
  /** Preferred seat; server picks the first free one if omitted/taken. */
  seat?: number;
}

export interface TableLeavePayload {
  tableId: string;
  requestId: string;
}

export interface GameActionPayload {
  tableId: string;
  handId: string;
  actionId: string;
  expectedVersion?: number;
  action: { type: ActionType; amount?: number };
}

export interface GameReconnectPayload {
  tableId: string;
  lastSeenSequence: number;
}

export interface ChatSendPayload {
  tableId: string;
  messageId: string;
  text: string;
}

export interface ReactionSendPayload {
  tableId: string;
  code: ReactionCode;
}

export const REACTION_CODES = [
  'GG',
  'NICE_HAND',
  'LOL',
  'WOW',
  'THINKING',
  'ANGRY',
  // Emotes (premium ones need an emote pack; see REACTION_PACKS in progression.contracts.ts).
  'CLAP',
  'THUMBS_UP',
  'LAUGH',
  'CRY',
  'COOL',
  'HEART',
  'FIRE',
  'SHOCK',
  'ROSE',
  'BLUFF',
  'LUCKY',
  'ALL_IN',
] as const;
export type ReactionCode = (typeof REACTION_CODES)[number];

/** Socket.IO ack for every client event. */
export interface Ack<T = unknown> {
  ok: boolean;
  error?: string;
  data?: T;
}

// server -> client payloads

export interface SnapshotPayload {
  state: PokerTableState;
  /** Only present for the receiving user when seated in the hand. */
  myCards: Card[] | null;
  mySeat: number | null;
  legalActions: LegalActions | null;
  /** TABLE_THEME to draw: the host's on private tables, otherwise the viewer's own. */
  myTheme?: string;
}

export interface PlayerJoinedPayload {
  player: PublicPlayerState;
}
export interface PlayerLeftPayload {
  seat: number;
  userId: string;
}
export interface GameStartedPayload {
  state: PokerTableState;
}
export interface CardsPrivatePayload {
  seat: number;
  cards: Card[];
}
export interface CardsCommunityPayload {
  street: 'FLOP' | 'TURN' | 'RIVER';
  cards: Card[];
  board: Card[];
}
export interface GameTurnPayload {
  seat: number;
  deadline: number;
  legalActions: LegalActions;
}
export interface ActionAcceptedPayload {
  seat: number;
  actionId: string | null;
  action: { type: ActionType; amount: number };
  timedOut: boolean;
  state: PokerTableState;
}
export interface ActionRejectedPayload {
  actionId: string;
  reason: string;
  version: number;
}
export interface PotUpdatedPayload {
  pot: number;
  pots: PotView[];
}
export interface GameFinishedPayload {
  result: HandResult;
  state: PokerTableState;
}
export interface WalletUpdatedPayload {
  balance: number;
  version: number;
}
export interface ChatMessagePayload {
  messageId: string;
  userId: string;
  username: string;
  text: string;
  at: number;
}
export interface ReactionPayload {
  seat: number | null;
  userId: string;
  code: ReactionCode;
}

// ---------------------------------------------------------------- REST -----

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresIn: number;
}

export interface MeResponse {
  id: string;
  username: string;
  email: string | null;
  avatar: string;
  level: number;
  xp: number;
  isGuest: boolean;
  wallet: { balance: number; version: number };
}

export interface AuthResponse extends AuthTokens {
  user: MeResponse;
}

export interface TableSummary {
  tableId: string;
  name: string;
  kind: TableKind;
  maxSeats: number;
  seated: number;
  /** Who is sitting there right now (live). */
  players: { userId: string; username: string; avatar: string; isBot: boolean }[];
  smallBlind: number;
  bigBlind: number;
  minBuyIn: number;
  maxBuyIn: number;
  status: TableStatus;
  /** Read-only watchers (max 50). */
  spectators?: number;
  /** Private table protected by a PIN (owner / invited players skip it). */
  requiresPin?: boolean;
  stakes?: 'micro' | 'low' | 'mid' | 'high';
  /** Private rooms. roomCode is only included for the host. */
  hostUserId?: string;
  waitingForHost?: boolean;
  roomCode?: string;
  /** Admin-chosen look (see PokerTableState.design). */
  design?: TableDesign;
}

export interface LobbyResponse {
  modes: { id: string; title: string; subtitle: string; enabled: boolean }[];
  tables: TableSummary[];
  dailyReward: {
    available: boolean;
    amount: number;
    nextAt: number | null;
    /** 7-day streak: day the next claim pays (1..7), chips per day, reset deadline. */
    streakDay?: number;
    ladder?: number[];
    resetsAt?: number | null;
  };
  /** False when the wallet can't cover the cheapest cash table's minimum buy-in. */
  canAffordCheapestTable?: boolean;
}

export interface WalletTransactionView {
  id: string;
  type: string;
  amount: number;
  balanceAfter: number;
  reference: string;
  createdAt: number;
}

// ------------------------------------------------------- lobby + invites ---

export type PresenceStatus = 'LOBBY' | 'PLAYING';

export interface OnlinePlayer {
  userId: string;
  username: string;
  avatar: string;
  level: number;
  status: PresenceStatus;
  tableId: string | null;
  tableName: string | null;
  /** ISO country code, when the player set one. */
  country?: string;
}

export interface LobbyUpdatePayload {
  tables: TableSummary[];
  onlineCount: number;
  /** Up to 100 online players, the receiver included (filter yourself out by userId). */
  players: OnlinePlayer[];
}

export interface InviteSendPayload {
  toUserId: string;
  requestId: string;
  /**
   * Table to invite to. Omit to let the server pick: the sender's current
   * non-practice table if it has a free seat, otherwise a new private table.
   */
  tableId?: string;
}

export interface InviteRespondPayload {
  inviteId: string;
  accept: boolean;
}

export interface InviteCancelPayload {
  inviteId: string;
}

export interface InviteView {
  inviteId: string;
  from: { userId: string; username: string; avatar: string; level: number };
  toUserId: string;
  table: TableSummary;
  createdAt: number;
  expiresAt: number;
}

export interface InviteReceivedPayload {
  invite: InviteView;
}

export type InviteStatus = 'ACCEPTED' | 'DECLINED' | 'EXPIRED' | 'CANCELLED';

export interface InviteResultPayload {
  inviteId: string;
  status: InviteStatus;
  /** On ACCEPTED both clients should open this table and emit table:join. */
  tableId: string;
  fromUserId: string;
  toUserId: string;
}

// ------------------------------------------------------- store (RevenueCat) ---
// Prices/titles always come from the native store via the RevenueCat SDK.
// The server only maps product ids to what they grant, and verifies purchases
// with RevenueCat's REST API before granting anything.

export type StoreItemKind = 'CHIPS' | 'VIP';

export interface StoreCatalogItem {
  /** Store / RevenueCat product identifier (same id on App Store, Play and Test Store). */
  productId: string;
  kind: StoreItemKind;
  /** Chips credited once per purchase (CHIPS only). */
  chips: number;
  /** Optional marketing badge, e.g. "Best value". */
  badge: string | null;
}

export interface StoreProductsResponse {
  items: StoreCatalogItem[];
  /** Entitlement id that unlocks VIP in RevenueCat (any active entitlement also counts). */
  vipEntitlement: string;
}

export interface VipStatus {
  active: boolean;
  /** Epoch ms; null = lifetime or not active. */
  expiresAt: number | null;
  productId: string | null;
}

/** POST /v1/purchases/sync — call after every purchase/restore (idempotent). */
export interface PurchaseSyncResponse {
  wallet: { balance: number; version: number };
  vip: VipStatus;
  /** Chip grants applied by THIS call (empty when already fulfilled). */
  granted: { productId: string; chips: number; transactionId: string }[];
}
