/**
 * PokerVerse ADMIN API contracts (v1) — spec §16. Self-contained (no imports):
 * copied to ../zynga-admin/lib/admin.contracts.ts by `npm run contracts:sync`.
 *
 * Virtual chips only: there is no cash value, no cash-out and no arbitrary
 * balance edit. Every chip movement is a ledger row with an idempotency key.
 *
 * ── Authentication ──────────────────────────────────────────────────────────
 * `Authorization: Bearer <admin accessToken>` (HS256, aud `pokerverse-admin`,
 * 8 h; player tokens are NOT accepted). Break-glass: `x-admin-key: <ADMIN_API_KEY>`
 * acts as SUPER_ADMIN (actor `break-glass`) and is audited like any admin.
 * 401 = missing/invalid/expired credentials or deactivated admin,
 * 403 `{ code: 'ADMIN_PERMISSION_DENIED', permission }` = signed in, role lacks it.
 * Errors: `{ statusCode, message, error?, code? }`. Validation errors: 400.
 *
 * ── Pagination ──────────────────────────────────────────────────────────────
 * Lists take `?limit=1..100` (default 25) and `?cursor=<nextCursor>`; they
 * answer `Page<T>` = `{ items, nextCursor, total }`. All times are epoch ms.
 *
 * ── Routes (all under /v1) ─────────────────────── method path → permission ─
 * Auth / admins / audit
 *   POST   /admin/auth/login                              public (throttled 10/min/IP) → AdminLoginResponse
 *   GET    /admin/auth/me                                 any admin → AdminIdentity
 *   POST   /admin/auth/change-password                    any admin → 204
 *   GET    /admin/roles                                   any admin → RoleMatrixResponse
 *   GET    /admin/admins                                  admins.manage → { items: AdminUserView[] }
 *   POST   /admin/admins                                  admins.manage → 201 CreateAdminResponse
 *   PATCH  /admin/admins/:adminId                         admins.manage → AdminUserView
 *   POST   /admin/admins/:adminId/reset-password          admins.manage → CreateAdminResponse
 *   GET    /admin/audit?actor=&action=&target=&cursor=    audit.read → Page<AdminAuditEntry>
 * 1 Dashboard
 *   GET    /admin/dashboard                               dashboard.read → DashboardResponse
 * 2 Players
 *   GET    /admin/players?q=&platform=&method=&status=&guest=&vip=&sort=   players.read → Page<AdminPlayerListItem>
 *   GET    /admin/players/:userId                         players.read → AdminPlayerDetail
 *   POST   /admin/players/:userId/suspend                 players.suspend → PlayerActionResponse
 *   POST   /admin/players/:userId/ban                     players.suspend → PlayerActionResponse
 *   POST   /admin/players/:userId/unsuspend               players.suspend → PlayerActionResponse
 *   POST   /admin/players/:userId/logout                  players.support → PlayerActionResponse
 *   POST   /admin/players/:userId/reset-username          players.support → PlayerActionResponse
 *   POST   /admin/players/:userId/notes                   players.support → 201 SupportNote
 * 3 Live games
 *   GET    /admin/tables?kind=&status=&q=                 tables.read → Page<AdminTableListItem>
 *   GET    /admin/tables/:tableId                         tables.read → AdminTableDetail (never hole cards)
 *   POST   /admin/tables/:tableId/close                   tables.manage → CloseTableResponse
 *   POST   /admin/tables/:tableId/kick                    tables.manage → KickPlayerResponse
 * 4 Table templates
 *   GET    /admin/table-templates                         tables.read → { items: TableTemplateView[] }
 *   POST   /admin/table-templates                         tables.manage → 201 TableTemplateView
 *   PATCH  /admin/table-templates/:templateId             tables.manage → TableTemplateView (enabled:false = disable)
 *   POST   /admin/table-templates/:templateId/open        tables.manage → 201 AdminTableListItem
 * 5 Wallet
 *   GET    /admin/wallet/users/:userId                    wallet.read → AdminWalletView
 *   GET    /admin/wallet/users/:userId/transactions?type=&group=&from=&to=   wallet.read → Page<AdminLedgerEntry>
 *   GET    /admin/wallet/ledger?type=&userId=&from=&to=&minAbsAmount=        wallet.read → Page<AdminLedgerEntry>
 *   GET    /admin/wallet/reconciliation                   wallet.read → ReconciliationReport
 *   GET    /admin/wallet/debts                            wallet.read → { items: ChipDebtItem[]; totalDebt }
 *   POST   /admin/wallet/adjustments                      wallet.adjust → 201 AdjustmentResponse (200 on idempotent replay)
 * 6 Billing
 *   GET    /admin/billing/purchases?userId=&productId=&store=&status=&from=&to=  billing.read → Page<AdminPurchaseItem>
 *   GET    /admin/billing/refunds                         billing.read → Page<AdminRefundItem>
 *   GET    /admin/billing/subscriptions?state=            billing.read → Page<AdminSubscriptionItem>
 *   GET    /admin/billing/products                        billing.read → { items: AdminProductItem[] }
 *   POST   /admin/billing/users/:userId/sync              billing.sync → BillingSyncResponse
 * 7 Tournaments
 *   GET    /admin/tournaments?status=&type=               tournaments.read → Page<AdminTournamentItem>
 *   GET    /admin/tournaments/presets                     tournaments.read → { structures: BlindStructurePreset[] }
 *   GET    /admin/tournaments/:tournamentId               tournaments.read → AdminTournamentDetail
 *   POST   /admin/tournaments                             tournaments.manage → 201 AdminTournamentItem
 *   POST   /admin/tournaments/:tournamentId/cancel        tournaments.manage → AdminTournamentItem (entries refunded)
 * 8 Clubs
 *   GET    /admin/clubs?q=                                clubs.read → Page<AdminClubItem>
 *   GET    /admin/clubs/:clubId                           clubs.read → AdminClubDetail
 *   POST   /admin/clubs/:clubId/delete                    clubs.moderate → 204
 *   POST   /admin/clubs/:clubId/members/:userId/remove    clubs.moderate → 204
 *   POST   /admin/clubs/:clubId/pin/clear                 clubs.moderate → 204
 *   POST   /admin/clubs/:clubId/messages/:messageId/delete  clubs.moderate → 204
 * 9 Rewards & events
 *   GET    /admin/rewards/daily                           rewards.read → DailyLadderView
 *   PUT    /admin/rewards/daily                           rewards.manage → DailyLadderView
 *   GET    /admin/rewards/missions                        rewards.read → MissionsPoolView
 *   POST   /admin/rewards/grant                           rewards.grant → 201 AdjustmentResponse (200 on replay)
 *   GET    /admin/events                                  rewards.read → { items: AdminLiveEvent[] }
 *   POST   /admin/events                                  rewards.manage → 201 AdminLiveEvent
 *   POST   /admin/events/:eventId/end                     rewards.manage → AdminLiveEvent
 * 10 Content
 *   GET    /admin/content/news                            content.read → { items: AdminNewsItem[] }
 *   POST   /admin/content/news                            content.manage → 201 AdminNewsItem
 *   PATCH  /admin/content/news/:newsId                    content.manage → AdminNewsItem
 *   DELETE /admin/content/news/:newsId                    content.manage → 204
 *   GET    /admin/content/banners                         content.read → { items: BannerView[] }
 *   POST   /admin/content/banners                         content.manage → 201 BannerView
 *   PATCH  /admin/content/banners/:bannerId               content.manage → BannerView
 *   DELETE /admin/content/banners/:bannerId               content.manage → 204
 *   GET    /admin/content/broadcasts                      content.read → { items: BroadcastView[] }
 *   POST   /admin/content/broadcasts                      notifications.broadcast → 201 BroadcastView (429 BROADCAST_RATE_LIMITED)
 *   (players: GET /v1/banners → { items: PublicBanner[] } — active banners)
 * 11 Moderation (existing routes, now RBAC)
 *   GET    /admin/moderation/queue                        moderation.read → { items: QueueItemView[] }
 *   GET    /admin/moderation/users/:userId                moderation.read → moderation case
 *   POST   /admin/moderation/users/:userId/resolve        moderation.act
 *   POST   /admin/moderation/users/:userId/unsuspend      moderation.act
 *   GET    /admin/moderation/appeals?status=              moderation.read
 *   POST   /admin/moderation/appeals/:appealId/decide     moderation.act
 *   GET    /admin/moderation/audit                        moderation.read (moderation slice of the central audit)
 *   GET    /admin/moderation/chat-violations?channel=&userId=   moderation.read → Page<ChatViolationView>
 *   GET    /admin/fraud/cases                             fraud.read (existing)
 * 12 Support
 *   GET    /admin/support/tickets?status=&category=&assignee=&q=   support.read → Page<AdminTicketItem>
 *   GET    /admin/support/tickets/:ticketId               support.read → AdminTicketDetail
 *   POST   /admin/support/tickets/:ticketId/reply         support.reply → AdminTicketDetail
 *   POST   /admin/support/tickets/:ticketId/status        support.reply → AdminTicketDetail
 *   POST   /admin/support/tickets/:ticketId/assign        support.reply → AdminTicketDetail
 *   GET    /admin/support/bugs                            support.read → Page<AdminBugItem>
 * 13 Analytics
 *   GET    /admin/analytics/retention?days=30             analytics.read → RetentionResponse
 *   GET    /admin/analytics/engagement?days=14            analytics.read → EngagementResponse
 *   GET    /admin/analytics/revenue?days=14               analytics.read → RevenueResponse
 *   GET    /admin/analytics/funnel                        analytics.read → FunnelResponse
 *   GET    /admin/analytics/platforms                     analytics.read → PlatformSplitResponse
 *   GET    /admin/analytics/summary?days=                 analytics.read (existing event counts)
 * 14 System settings
 *   GET    /admin/settings                                settings.read → RuntimeSettingsView
 *   PATCH  /admin/settings                                settings.manage → RuntimeSettingsView
 *   GET    /admin/settings/history                        settings.read → { items: SettingsVersion[] }
 *   POST   /admin/settings/rollback                       settings.manage → RuntimeSettingsView
 * 15 Legacy (kept, RBAC)
 *   GET    /admin/news  POST /admin/news  PATCH /admin/news/:id   content.manage (use /admin/content/news)
 *
 * Client headers on every player request (signup/login source tracking):
 *   x-platform: android | ios      x-app-version: 1.2.3      (x-device-name as before)
 */

// ===================================================================== common

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
  /** Matches before paging. */
  total: number;
}

export interface PageQuery {
  /** 1–100, default 25 */
  limit?: number;
  cursor?: string;
}

/** 403 body when the role lacks the permission. */
export interface AdminPermissionDeniedError {
  statusCode: 403;
  code: 'ADMIN_PERMISSION_DENIED';
  message: string;
  permission: AdminPermission;
}

// ======================================================== roles & permissions

export const ADMIN_ROLES = ['SUPER_ADMIN', 'OPERATIONS', 'SUPPORT', 'FINANCE', 'MODERATOR', 'ANALYST'] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

export const ADMIN_PERMISSIONS = [
  'dashboard.read',
  'players.read',
  'players.suspend',
  'players.support',
  'wallet.read',
  'wallet.adjust',
  'billing.read',
  'billing.sync',
  'tables.read',
  'tables.manage',
  'tournaments.read',
  'tournaments.manage',
  'clubs.read',
  'clubs.moderate',
  'rewards.read',
  'rewards.manage',
  'rewards.grant',
  'content.read',
  'content.manage',
  'notifications.broadcast',
  'moderation.read',
  'moderation.act',
  'fraud.read',
  'support.read',
  'support.reply',
  'analytics.read',
  'settings.read',
  'settings.manage',
  'admins.manage',
  'audit.read',
] as const;
export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];

/**
 * The permission matrix (authoritative copy: the backend's admin-roles.ts;
 * GET /admin/roles returns it). Notes:
 * - FINANCE reads ledgers/purchases and issues compensating adjustments with
 *   a reason — there is no arbitrary balance edit for anyone.
 * - SUPPORT: lookups and limited actions (force logout, username reset, notes,
 *   purchase re-sync, ticket replies); no suspensions, no chip movements.
 * - ANALYST: read-only aggregates (dashboard, analytics); no player PII.
 */
export const ROLE_PERMISSIONS: Record<AdminRole, readonly AdminPermission[]> = {
  SUPER_ADMIN: ADMIN_PERMISSIONS,
  OPERATIONS: [
    'dashboard.read', 'players.read', 'tables.read', 'tables.manage', 'tournaments.read', 'tournaments.manage',
    'clubs.read', 'rewards.read', 'rewards.manage', 'rewards.grant', 'content.read', 'content.manage',
    'notifications.broadcast', 'support.read', 'moderation.read', 'analytics.read', 'settings.read', 'settings.manage',
  ],
  SUPPORT: [
    'dashboard.read', 'players.read', 'players.support', 'wallet.read', 'billing.read', 'billing.sync', 'tables.read',
    'tournaments.read', 'clubs.read', 'content.read', 'moderation.read', 'support.read', 'support.reply',
  ],
  FINANCE: ['dashboard.read', 'players.read', 'wallet.read', 'wallet.adjust', 'billing.read', 'billing.sync', 'analytics.read', 'audit.read'],
  MODERATOR: [
    'dashboard.read', 'players.read', 'players.suspend', 'players.support', 'tables.read', 'clubs.read', 'clubs.moderate',
    'moderation.read', 'moderation.act', 'fraud.read', 'support.read',
  ],
  ANALYST: ['dashboard.read', 'analytics.read'],
};

export interface RoleMatrixResponse {
  roles: AdminRole[];
  permissions: AdminPermission[];
  matrix: Record<AdminRole, AdminPermission[]>;
}

// ========================================================================= auth

/** POST /admin/auth/login — 200, or 401 "Invalid email or password" (same for unknown, wrong, deactivated). */
export interface AdminLoginRequest {
  email: string;
  password: string;
}

export interface AdminIdentity {
  id: string;
  email: string;
  name: string;
  role: AdminRole;
  permissions: AdminPermission[];
  /** Set for temporary passwords: the console should force POST /admin/auth/change-password. */
  mustChangePassword: boolean;
}

export interface AdminLoginResponse {
  accessToken: string;
  /** Seconds (8 h). */
  expiresIn: number;
  admin: AdminIdentity;
}

/** POST /admin/auth/change-password → 204. 401 when currentPassword is wrong. newPassword 12–128 chars. */
export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
}

// ================================================================ admin users

export interface AdminUserView {
  id: string;
  email: string;
  name: string;
  role: AdminRole;
  active: boolean;
  mustChangePassword: boolean;
  createdAt: number;
  lastLoginAt: number | null;
}

/** POST /admin/admins */
export interface CreateAdminRequest {
  email: string;
  /** 2–80 chars */
  name: string;
  role: AdminRole;
}

/** Shown once; the new admin must change it at first sign-in. */
export interface CreateAdminResponse {
  admin: AdminUserView;
  temporaryPassword: string;
}

/** PATCH /admin/admins/:adminId — at least one field. You cannot demote/deactivate yourself or the last active SUPER_ADMIN (409). */
export interface UpdateAdminRequest {
  name?: string;
  role?: AdminRole;
  active?: boolean;
}

// ======================================================================= audit

export type AuditTargetType =
  | 'PLAYER' | 'ADMIN' | 'TABLE' | 'TABLE_TEMPLATE' | 'WALLET' | 'PURCHASE' | 'TOURNAMENT' | 'CLUB' | 'REWARDS'
  | 'EVENT' | 'NEWS' | 'BANNER' | 'BROADCAST' | 'TICKET' | 'SETTINGS' | 'APPEAL' | 'SYSTEM';

/** One row per mutating admin action (moderation actions included). */
export interface AdminAuditEntry {
  id: string;
  at: number;
  actorId: string;
  /** Admin email, `break-glass` for x-admin-key, `user:<id>` for player-initiated moderation events (appeals). */
  actor: string;
  actorRole: AdminRole | null;
  /** e.g. PLAYER_SUSPEND, WALLET_ADJUST, SETTINGS_UPDATE, REPORTS_BAN */
  action: string;
  targetType: AuditTargetType;
  targetId: string | null;
  reason: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  ip: string | null;
}

/** GET /admin/audit query */
export interface AuditQuery extends PageQuery {
  /** Actor email or id (exact). */
  actor?: string;
  /** Action prefix, e.g. `PLAYER_` */
  action?: string;
  /** Target id (exact). */
  target?: string;
  targetType?: AuditTargetType;
}

// ===================================================== signup / login sources

export type SignupPlatform = 'ANDROID' | 'IOS' | 'WEB' | 'UNKNOWN';
export type SignupMethod = 'GUEST' | 'EMAIL' | 'GOOGLE' | 'APPLE';
/** How a sign-in happened (REFRESH = token refresh). */
export type LoginMethod = SignupMethod | 'REFRESH';

export interface PlayerSourceView {
  signupPlatform: SignupPlatform;
  signupMethod: SignupMethod;
  signupAppVersion: string | null;
  /** Methods added later (guest → email/Google/Apple), oldest first. */
  linkedMethods: { method: SignupMethod; at: number }[];
  lastLoginAt: number | null;
  lastLoginPlatform: SignupPlatform | null;
  lastLoginMethod: LoginMethod | null;
  lastLoginAppVersion: string | null;
  /** Last authenticated request (updated at most once a minute). */
  lastSeenAt: number | null;
  /** UTC days with activity in the last 90 days (count). */
  activeDays90: number;
  /** ISO 3166-1 alpha-2 where the account signed up (from IP, else device region). */
  signupCountry: string | null;
  /** Where the account last played from. */
  lastCountry: string | null;
  /** IP = detected from the network address; DEVICE = the phone's region setting. */
  countrySource: 'IP' | 'DEVICE' | null;
  /** Distinct countries seen, oldest first (max 10). */
  countriesSeen: string[];
}

// ==================================================================== 1 dashboard

/** platform → method → count */
export type PlatformMethodMatrix = Record<SignupPlatform, Record<SignupMethod, number>>;

export interface DailyPoint {
  /** YYYY-MM-DD (UTC) */
  date: string;
  value: number;
}

export interface DashboardResponse {
  generatedAt: number;
  players: {
    total: number;
    guests: number;
    newToday: number;
    new7d: number;
    new30d: number;
    suspended: number;
    banned: number;
  };
  activity: { dau: number; wau: number; mau: number; onlineNow: number };
  tables: { open: number; active: number; seatedPlayers: number; spectators: number; handsLastHour: number; handsPerMinute: number };
  purchases: {
    countToday: number;
    count7d: number;
    chipsToday: number;
    chips7d: number;
    /** productId → count, last 7 days */
    byProduct7d: Record<string, number>;
    refunds7d: number;
  };
  vip: { active: number };
  economy: { chipsInWallets: number; chipsOnTables: number; chipsInCirculation: number; chipDebt: number; reconciliationMismatches: number };
  signups: { today: PlatformMethodMatrix; last7d: PlatformMethodMatrix; last30d: PlatformMethodMatrix };
  /** ISO country code → count. `players`: where each account last played from; `online`: playing right now; `signups30d`: where new accounts came from. 'ZZ' = unknown. */
  countries: { players: Record<string, number>; online: Record<string, number>; signups30d: Record<string, number> };
  queues: { openReports: number; openTickets: number; pendingAppeals: number };
  /** 14 days, oldest first. */
  series: { signups: DailyPoint[]; dau: DailyPoint[]; purchases: DailyPoint[] };
}

// ==================================================================== 2 players

export type AdminPlayerStatus = 'ACTIVE' | 'SUSPENDED' | 'BANNED' | 'DELETED';

export interface AdminPlayerListItem extends PlayerSourceView {
  userId: string;
  playerId: string;
  username: string;
  /** Masked (`j***@example.com`) for roles without players.read. */
  email: string | null;
  emailVerified: boolean;
  isGuest: boolean;
  status: AdminPlayerStatus;
  vip: boolean;
  level: number;
  balance: number;
  /** The profile country if the player set one, else the detected one (IP / device region). */
  country: string | null;
  online: boolean;
  createdAt: number;
}

export interface PlayerSearchQuery extends PageQuery {
  /** Username (contains), email (contains), playerId (PV-…) or userId (exact). */
  q?: string;
  platform?: SignupPlatform;
  method?: SignupMethod;
  status?: AdminPlayerStatus;
  /** 'true' | 'false' */
  guest?: boolean;
  vip?: boolean;
  /** ISO 3166-1 alpha-2 (profile country, else detected country). */
  country?: string;
  /** Default `createdAt` (newest first). */
  sort?: 'createdAt' | 'lastSeenAt' | 'balance';
}

export interface AdminSessionView {
  id: string;
  deviceName: string;
  method: string;
  createdAt: number;
  lastUsedAt: number;
}

export interface AdminLedgerEntry {
  id: string;
  userId: string;
  type: string;
  amount: number;
  balanceAfter: number;
  reference: string;
  createdAt: number;
}

export interface AdminSuspensionView {
  suspensionId: string;
  category: string;
  reason: string;
  startedAt: number;
  until: number | null;
  permanent: boolean;
  by: string;
  liftedAt: number | null;
  liftReason: string | null;
  appealStatus: 'PENDING' | 'UPHELD' | 'OVERTURNED' | null;
}

export interface SupportNote {
  id: string;
  userId: string;
  text: string;
  by: string;
  at: number;
}

export interface AdminPlayerDetail {
  player: AdminPlayerListItem & {
    avatar: string;
    birthYear: number | null;
    profileCompleted: boolean;
    usernameChangedAt: number | null;
    linkedProviders: string[];
    hasPassword: boolean;
  };
  sessions: AdminSessionView[];
  wallet: { balance: number; chipDebt: number; lifetimePurchasedChips: number; lifetimeRewardChips: number; recent: AdminLedgerEntry[] };
  purchases: AdminPurchaseItem[];
  vip: { active: boolean; productId: string | null; expiresAt: number | null };
  progression: { level: number; xp: number; handsPlayed: number; handsWon: number; tournamentsPlayed: number } | null;
  club: { clubId: string; name: string; tag: string; role: string } | null;
  friendsCount: number;
  tables: { tableId: string; name: string; kind: string; seat: number }[];
  reportsAgainst: AdminReportItem[];
  reportsFiled: AdminReportItem[];
  suspensions: AdminSuspensionView[];
  notes: SupportNote[];
  tickets: { ticketId: string; subject: string; status: string; updatedAt: number }[];
}

export interface AdminReportItem {
  reportId: string;
  reporterId: string;
  targetUserId: string;
  reason: string;
  details: string | null;
  status: string;
  createdAt: number;
}

/** POST /admin/players/:id/suspend — durationHours 1..2160; reason is player-facing (5–500). */
export interface SuspendPlayerRequest {
  reason: string;
  durationHours: number;
  /** Default OTHER */
  category?: 'CHEATING' | 'COLLUSION' | 'ABUSIVE_CHAT' | 'BAD_NAME' | 'SPAM' | 'FRAUD' | 'OTHER';
}
/** POST /admin/players/:id/ban (permanent until lifted or an appeal is overturned). */
export interface BanPlayerRequest {
  reason: string;
  category?: SuspendPlayerRequest['category'];
}
/** unsuspend / logout / reset-username: an internal reason (3–500) for the audit log. */
export interface ReasonRequest {
  reason: string;
}
/** POST /admin/players/:id/notes — 1–2000 chars, internal only. */
export interface AddNoteRequest {
  text: string;
}

export interface PlayerActionResponse {
  userId: string;
  action: 'SUSPEND' | 'BAN' | 'UNSUSPEND' | 'LOGOUT' | 'RESET_USERNAME';
  status: AdminPlayerStatus;
  /** RESET_USERNAME: the new name. */
  username?: string;
  suspension?: AdminSuspensionView | null;
}

// ============================================================== 3 live tables

export type AdminTableKind = 'CASH' | 'PRACTICE' | 'PRIVATE' | 'TOURNAMENT';

export interface AdminTableListItem {
  tableId: string;
  name: string;
  kind: AdminTableKind;
  smallBlind: number;
  bigBlind: number;
  minBuyIn: number;
  maxBuyIn: number;
  seated: number;
  humans: number;
  maxSeats: number;
  /** WAITING | PREFLOP | FLOP | TURN | RIVER | SHOWDOWN | FINISHED */
  status: string;
  handInProgress: boolean;
  handNumber: number;
  spectators: number;
  lastActivityAt: number;
  ownerId: string | null;
  templateId: string | null;
  closing: boolean;
}

export interface AdminSeatView {
  seat: number;
  userId: string;
  username: string;
  isBot: boolean;
  stack: number;
  betThisRound: number;
  totalCommitted: number;
  status: string;
  connected: boolean;
}

/** Public state only: community cards, pots, stacks. Hole cards are never sent to the admin API. */
export interface AdminTableDetail extends AdminTableListItem {
  handId: string | null;
  dealerSeat: number | null;
  currentTurnSeat: number | null;
  communityCards: string[];
  pot: number;
  currentBet: number;
  seats: AdminSeatView[];
  recent: { hands: number; avgPot: number; handsPerHour: number; playersPerFlopPct: number };
}

/**
 * POST /admin/tables/:id/close.
 * AFTER_HAND: no new hands; everyone is cashed out when the current hand settles (or now, if none is running).
 * NOW: the hand in progress is voided — every player gets back the stack they had when it started — and the table closes.
 */
export interface CloseTableRequest {
  mode: 'AFTER_HAND' | 'NOW';
  reason: string;
}
export interface CloseTableResponse {
  tableId: string;
  closed: boolean;
  /** AFTER_HAND with a hand running: true until it settles. */
  pending: boolean;
  /** Chips returned to wallets now (cash/private tables). */
  cashedOut: number;
}

/** POST /admin/tables/:id/kick — folds them if needed; chips go back to the wallet (now or after the hand). */
export interface KickPlayerRequest {
  userId: string;
  reason: string;
}
export interface KickPlayerResponse {
  tableId: string;
  userId: string;
  cashedOut: number;
  cashOutPending: boolean;
}

// ============================================================ 4 table templates

/**
 * Table look (same shape as TableDesign in game.contracts). Colours are
 * `#RRGGBB`. Every field is optional; omitted fields come from the preset
 * (or the name-based automatic style).
 */
export interface TableDesignView {
  preset?: 'emerald' | 'midnight' | 'gold' | 'ruby' | 'sapphire' | 'teal' | 'royal' | 'onyx';
  shape?: 'oval' | 'stadium' | 'octagon' | 'hexagon' | 'roundedRect';
  feltColor?: string;
  railColor?: string;
  trim?: 'gold' | 'silver' | 'rose';
}

export interface TableTemplateView {
  templateId: string;
  name: string;
  maxSeats: 2 | 6 | 9;
  smallBlind: number;
  bigBlind: number;
  minBuyIn: number;
  maxBuyIn: number;
  /** null = server default (TURN_SECONDS env). */
  turnSeconds: number | null;
  enabled: boolean;
  /** Keep one table of this template open in the lobby (opened at startup / when enabled). */
  seeded: boolean;
  /** Look shown in the app; null = picked automatically from the name. */
  design: TableDesignView | null;
  createdAt: number;
  updatedAt: number;
  /** Open tables created from it. */
  openTables: number;
}

/**
 * Validation: bigBlind = 2 × smallBlind; minBuyIn ≥ 20 × bigBlind; maxBuyIn ≥ minBuyIn;
 * turnSeconds 5–120; name 3–40. Changes apply to tables opened afterwards.
 */
export interface CreateTableTemplateRequest {
  name: string;
  maxSeats: 2 | 6 | 9;
  smallBlind: number;
  bigBlind: number;
  minBuyIn: number;
  maxBuyIn: number;
  turnSeconds?: number | null;
  seeded?: boolean;
  enabled?: boolean;
  /** null clears it (automatic look). */
  design?: TableDesignView | null;
  reason?: string;
}
export type UpdateTableTemplateRequest = Partial<Omit<CreateTableTemplateRequest, 'reason'>> & { reason?: string };

// ===================================================================== 5 wallet

export interface AdminWalletView {
  userId: string;
  username: string | null;
  balance: number;
  version: number;
  chipDebt: number;
  lifetimePurchasedChips: number;
  lifetimeRewardChips: number;
  last30Days: { in: number; out: number };
  chipsOnTables: number;
}

/** Ledger filters: `type` = an exact tx type (ADMIN_ADJUSTMENT…), `group` = PURCHASE|REWARD|TABLE|REFUND. */
export interface LedgerQuery extends PageQuery {
  type?: string;
  group?: 'PURCHASE' | 'REWARD' | 'TABLE' | 'REFUND';
  userId?: string;
  from?: number;
  to?: number;
  minAbsAmount?: number;
}

export interface ReconciliationReport {
  checkedAt: number;
  wallets: number;
  transactions: number;
  totalBalance: number;
  ledgerSum: number;
  mismatches: { userId: string; stored: number; ledger: number; diff: number }[];
  ok: boolean;
}

export interface ChipDebtItem {
  userId: string;
  username: string | null;
  debt: number;
  balance: number;
}

/**
 * POST /admin/wallet/adjustments (FINANCE / SUPER_ADMIN). A compensating
 * ledger row of type ADMIN_ADJUSTMENT — not a balance edit. amount: non-zero
 * integer, |amount| ≤ 10,000,000; a debit can't take the balance below zero
 * (400 INSUFFICIENT_CHIPS). reason 5–500. idempotencyKey 8–100 [A-Za-z0-9_.:-]:
 * the same key replays the first result (200, duplicate: true); with other
 * parameters → 409 IDEMPOTENCY_KEY_REUSED.
 */
export interface AdjustmentRequest {
  userId: string;
  amount: number;
  reason: string;
  idempotencyKey: string;
}
export interface AdjustmentResponse {
  duplicate: boolean;
  transaction: AdminLedgerEntry;
  balance: number;
}

// ==================================================================== 6 billing

export type StoreNameView = 'APP_STORE' | 'PLAY_STORE' | 'TEST_STORE' | 'OTHER';

export interface AdminPurchaseItem {
  userId: string;
  username: string | null;
  productId: string;
  kind: 'CHIPS';
  chips: number;
  store: StoreNameView;
  /** Masked store transaction id. */
  transactionId: string;
  status: 'FULFILLED' | 'REFUNDED';
  purchasedAt: number;
}

export interface AdminRefundItem {
  userId: string;
  username: string | null;
  productId: string;
  transactionId: string;
  chips: number;
  debited: number;
  debt: number;
  at: number;
}

export type SubscriptionState = 'ACTIVE' | 'GRACE' | 'EXPIRED';

export interface AdminSubscriptionItem {
  userId: string;
  username: string | null;
  productId: string | null;
  state: SubscriptionState;
  periodType: 'MONTHLY' | 'YEARLY' | 'LIFETIME' | null;
  store: StoreNameView | null;
  expiresAt: number | null;
  willRenew: boolean;
  billingIssue: boolean;
  isSandbox: boolean;
}

export interface AdminProductItem {
  productId: string;
  kind: 'CHIPS' | 'VIP' | 'COSMETIC';
  chips: number;
  badge: string | null;
  /** COSMETIC: unlocked item id */
  itemId?: string;
}

export interface BillingSyncResponse {
  userId: string;
  balance: number;
  vip: { active: boolean; productId: string | null; expiresAt: number | null };
  granted: number;
}

// ================================================================ 7 tournaments

export type AdminTournamentStatus = 'UPCOMING' | 'REGISTRATION' | 'LATE_REGISTRATION' | 'RUNNING' | 'FINAL_TABLE' | 'COMPLETED' | 'CANCELLED';

export interface AdminTournamentItem {
  tournamentId: string;
  type: 'SIT_AND_GO' | 'SCHEDULED';
  templateId: string;
  name: string;
  status: AdminTournamentStatus;
  buyIn: number;
  guarantee: number;
  prizePool: number;
  startingStack: number;
  minPlayers: number;
  maxPlayers: number;
  entrants: number;
  entries: number;
  startsAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  tables: number;
  createdByAdmin: boolean;
  /** Only on the POST /admin/tournaments response: players announced to. */
  notified?: number;
}

export interface BlindLevelView {
  level: number;
  smallBlind: number;
  bigBlind: number;
  ante: number;
  minutes: number;
  isBreak?: boolean;
}

export interface BlindStructurePreset {
  preset: 'TURBO' | 'STANDARD' | 'DEEP';
  levels: BlindLevelView[];
}

export interface AdminTournamentDetail extends AdminTournamentItem {
  blindLevels: BlindLevelView[];
  currentLevel: number;
  players: { userId: string; username: string; status: string; stack: number | null; place: number | null }[];
  placements: { place: number; userId: string; username: string; prize: number }[];
}

/**
 * POST /admin/tournaments: name 3–60; buyIn 0–10,000,000; startingStack 500–1,000,000;
 * startsAt ≥ now + 5 min and ≤ now + 30 days; 2 ≤ minPlayers ≤ maxPlayers ≤ 540;
 * guarantee 0–100,000,000; registrationOpensMinutes 5–1440 (default 60); tableSize default 9.
 */
export interface CreateTournamentRequest {
  name: string;
  buyIn: number;
  startingStack: number;
  structure: 'TURBO' | 'STANDARD' | 'DEEP';
  startsAt: number;
  minPlayers: number;
  maxPlayers: number;
  guarantee?: number;
  tableSize?: 6 | 9;
  lateRegLevels?: number;
  reEntry?: boolean;
  registrationOpensMinutes?: number;
  /**
   * Announce it to every active player (inbox + push, category TOURNAMENTS,
   * which players can mute in their notification settings). Default true.
   */
  notifyPlayers?: boolean;
  /** Custom announcement text, 3–200 chars. Default: name, start time, buy-in and prize pool. */
  announcement?: string;
}

/** POST /admin/tournaments/:id/cancel — 409 when already COMPLETED/CANCELLED. */
export type CancelTournamentRequest = ReasonRequest;

// ======================================================================= 8 clubs

export interface AdminClubItem {
  clubId: string;
  name: string;
  tag: string;
  description: string;
  visibility: 'PUBLIC' | 'PRIVATE';
  memberCount: number;
  ownerId: string;
  ownerUsername: string | null;
  createdAt: number;
}

export interface AdminClubDetail extends AdminClubItem {
  members: { userId: string; username: string; role: string; joinedAt: number; lastChatAt: number | null }[];
  pinned: AdminClubMessage | null;
  /** Latest 50 chat messages, oldest first (deleted ones as `deleted: true`, empty text). */
  recentMessages: AdminClubMessage[];
}

export interface AdminClubMessage {
  messageId: string;
  seq: number;
  kind: 'TEXT' | 'SYSTEM';
  fromId: string | null;
  fromUsername: string | null;
  text: string;
  deleted: boolean;
  createdAt: number;
}

/** Club actions take `{ reason }` (3–500) in the body. */
export type ClubActionRequest = ReasonRequest;

// ===================================================================== 9 rewards

export interface DailyLadderView {
  /** Chips paid on streak day 1..N (N = 3..14). */
  ladder: number[];
  defaultLadder: number[];
  updatedAt: number | null;
  updatedBy: string | null;
}

/** PUT /admin/rewards/daily: 3–14 integers, each 1..1,000,000. */
export interface UpdateDailyLadderRequest {
  ladder: number[];
  reason: string;
}

export interface MissionTemplateView {
  id: string;
  period: 'DAILY' | 'WEEKLY';
  title: string;
  description: string;
  target: number;
  chips: number;
  xp: number;
  cosmetics: string[];
}

export interface MissionsPoolView {
  dailyPerPlayer: number;
  weeklyPerPlayer: number;
  daily: MissionTemplateView[];
  weekly: MissionTemplateView[];
  /** Active event multiplier on mission chips. */
  chipMultiplier: number;
}

/** POST /admin/rewards/grant: positive chips 1–1,000,000 as ADMIN_ADJUSTMENT (reference `admin-grant:`), idempotent like adjustments. */
export interface GrantRewardRequest {
  userId: string;
  amount: number;
  reason: string;
  idempotencyKey: string;
}

export interface AdminLiveEvent {
  id: string;
  title: string;
  description: string;
  startsAt: number;
  endsAt: number;
  effects: { xpMultiplier?: number; missionChipMultiplier?: number; royalFlushBonusChips?: number };
  /** ACTIVE | UPCOMING | ENDED */
  state: 'ACTIVE' | 'UPCOMING' | 'ENDED';
  /** Built-in (static/weekend) events can be ended (overridden), not edited. */
  source: 'BUILT_IN' | 'ADMIN';
}

/** POST /admin/events: multipliers 1–5, bonus chips 0–1,000,000, endsAt > startsAt, at most 60 days long. */
export interface CreateEventRequest {
  title: string;
  description: string;
  startsAt: number;
  endsAt: number;
  effects: { xpMultiplier?: number; missionChipMultiplier?: number; royalFlushBonusChips?: number };
  reason?: string;
}

// ===================================================================== 10 content

export type NewsCategoryView = 'NEWS' | 'EVENT' | 'UPDATE' | 'MAINTENANCE';

export interface AdminNewsItem {
  id: string;
  title: string;
  body: string;
  category: NewsCategoryView;
  imageKey: string | null;
  pinned: boolean;
  publishedAt: number;
  expiresAt: number | null;
  /** SCHEDULED | LIVE | EXPIRED */
  state: 'SCHEDULED' | 'LIVE' | 'EXPIRED';
}

export interface UpsertNewsRequest {
  title: string;
  body: string;
  category: NewsCategoryView;
  imageKey?: string | null;
  pinned?: boolean;
  publishedAt?: number;
  expiresAt?: number | null;
}

export interface BannerView {
  bannerId: string;
  title: string;
  subtitle: string | null;
  imageKey: string;
  /** App deep link, e.g. `pokerverse://tournaments/abc` or `pokerverse://store`. */
  deepLink: string | null;
  startsAt: number;
  endsAt: number | null;
  priority: number;
  active: boolean;
  /** Computed: active and inside the window. */
  live: boolean;
  createdAt: number;
}

export interface UpsertBannerRequest {
  title: string;
  subtitle?: string | null;
  imageKey: string;
  deepLink?: string | null;
  startsAt?: number;
  endsAt?: number | null;
  priority?: number;
  active?: boolean;
}

/** GET /v1/banners (players) */
export interface PublicBanner {
  bannerId: string;
  title: string;
  subtitle: string | null;
  imageKey: string;
  deepLink: string | null;
  endsAt: number | null;
}

/** Segment: omit fields for "everyone". */
export interface BroadcastSegment {
  platform?: 'ANDROID' | 'IOS';
  vip?: boolean;
}

/**
 * POST /admin/content/broadcasts → inbox + push via the notification pipeline
 * (respects player preferences/quiet hours). Rate limit: 1 per 5 minutes and
 * 10 per day (429 BROADCAST_RATE_LIMITED). title 3–80, body 3–300.
 */
export interface BroadcastRequest {
  title: string;
  body: string;
  segment?: BroadcastSegment;
  deepLink?: string;
  reason: string;
}

export interface BroadcastView {
  broadcastId: string;
  title: string;
  body: string;
  segment: BroadcastSegment;
  recipients: number;
  by: string;
  at: number;
}

// ================================================================== 11 moderation

export type ChatChannel = 'TABLE' | 'CLUB' | 'DM';

/** Messages the chat filter masked (ring buffer of the latest 1000). Original text is kept for review. */
export interface ChatViolationView {
  id: string;
  channel: ChatChannel;
  userId: string;
  username: string | null;
  /** tableId / clubId / recipient userId */
  contextId: string;
  original: string;
  masked: string;
  at: number;
}

// ===================================================================== 12 support

export type AdminTicketStatus = 'OPEN' | 'ANSWERED' | 'CLOSED';

export interface AdminTicketItem {
  ticketId: string;
  userId: string;
  username: string | null;
  category: string;
  subject: string;
  status: AdminTicketStatus;
  assignedTo: { adminId: string; email: string } | null;
  messages: number;
  lastMessageFrom: 'PLAYER' | 'SUPPORT';
  createdAt: number;
  updatedAt: number;
}

export interface AdminTicketDetail extends AdminTicketItem {
  thread: { from: 'PLAYER' | 'SUPPORT'; text: string; at: number }[];
}

/** POST …/reply: text 1–4000 (shown to the player); status default ANSWERED. */
export interface TicketReplyRequest {
  text: string;
  status?: AdminTicketStatus;
}
export interface TicketStatusRequest {
  status: AdminTicketStatus;
}
/** adminId null = unassign. */
export interface TicketAssignRequest {
  adminId: string | null;
}

export interface AdminBugItem {
  bugId: string;
  userId: string;
  username: string | null;
  appVersion: string;
  device: string;
  description: string;
  hasLogs: boolean;
  logs: string | null;
  createdAt: number;
}

// =================================================================== 13 analytics

export interface RetentionCohort {
  /** Signup day YYYY-MM-DD (UTC) */
  date: string;
  size: number;
  /** Fraction 0..1 of the cohort active on day N after signup; null when the day hasn't come yet. */
  d1: number | null;
  d7: number | null;
  d30: number | null;
}

export interface RetentionResponse {
  cohorts: RetentionCohort[];
  /** Size-weighted averages over cohorts with data. */
  average: { d1: number | null; d7: number | null; d30: number | null };
}

export interface EngagementDay {
  date: string;
  dau: number;
  hands: number;
  /** Hands dealt to humans / distinct human players that day. */
  avgHandsPerPlayer: number;
  /** Sign-ins + token refreshes that day. */
  sessions: number;
}

export interface EngagementResponse {
  days: EngagementDay[];
  totals: { hands: number; sessions: number; avgHandsPerPlayerPerDay: number };
}

export interface RevenueDay {
  date: string;
  purchases: number;
  purchasedChips: number;
  refunds: number;
  /** productId → count */
  byProduct: Record<string, number>;
  /** Chips created by rewards/bonuses (welcome, daily, missions, events, grants…). */
  chipsGranted: number;
}

export interface RevenueResponse {
  days: RevenueDay[];
  totals: { purchases: number; purchasedChips: number; refunds: number; chipsGranted: number; byProduct: Record<string, number> };
}

export interface FunnelResponse {
  signups: number;
  playedFirstHand: number;
  madeFirstPurchase: number;
  /** Fractions 0..1 */
  signupToHand: number;
  handToPurchase: number;
  signupToPurchase: number;
}

export interface PlatformSplitResponse {
  signups: PlatformMethodMatrix;
  /** Last-login platform of players active in 30 days. */
  active30d: Record<SignupPlatform, number>;
  /** App version → players (last login version, active in 30 days). */
  appVersions: { platform: SignupPlatform; version: string; players: number }[];
}

// ================================================================ 14 settings

export interface PlatformSettings {
  minSupportedVersion: string;
  latestVersion: string;
  storeUrl: string;
}

export interface RuntimeSettingsView {
  /** Increments on every change; rollback targets a version. */
  version: number;
  /** ENV = no runtime override in effect. */
  source: 'ENV' | 'RUNTIME';
  platforms: { android: PlatformSettings; ios: PlatformSettings };
  maintenance: { active: boolean; message: string; until: number | null };
  featureFlags: Record<string, boolean>;
  updatedAt: number | null;
  updatedBy: string | null;
}

/**
 * PATCH /admin/settings — any subset; overrides env until restart.
 * Versions are semver (x.y.z); latestVersion ≥ minSupportedVersion; storeUrl https.
 * featureFlags: keys [A-Za-z0-9_.-]{1,64}; a value of null removes the runtime value (back to env/default).
 */
export interface UpdateSettingsRequest {
  reason: string;
  platforms?: { android?: Partial<PlatformSettings>; ios?: Partial<PlatformSettings> };
  maintenance?: { active: boolean; message?: string; until?: number | null };
  featureFlags?: Record<string, boolean | null>;
}

export interface SettingsVersion {
  version: number;
  at: number;
  by: string;
  reason: string;
  settings: Omit<RuntimeSettingsView, 'version' | 'updatedAt' | 'updatedBy' | 'source'>;
}

/** POST /admin/settings/rollback — version 0 = back to env values. */
export interface RollbackSettingsRequest {
  version: number;
  reason: string;
}
