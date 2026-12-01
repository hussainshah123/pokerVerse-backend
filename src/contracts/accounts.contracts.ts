/**
 * PokerVerse accounts, social, clubs and support contracts (v1).
 *
 * Wire format for profile, sessions, friends, blocks, follows, reports,
 * clubs, support and privacy. The mobile app keeps a byte-identical copy at
 * `zyng/src/types/accounts.contracts.ts`; run `npm run contracts:sync` in the
 * backend after changing it.
 *
 * Keep it dependency-free (types + plain constants only). Errors use Nest's
 * body `{ statusCode, message, error }`, plus `code` (one of
 * `AccountErrorCode`) where the client needs to branch on it.
 */

export const ACCOUNTS_CONTRACT_VERSION = 1;

// ---------------------------------------------------------------- errors ---

export type AccountErrorCode =
  | 'USERNAME_INVALID'
  | 'USERNAME_RESERVED'
  | 'USERNAME_PROFANITY'
  | 'USERNAME_TAKEN'
  | 'USERNAME_CHANGE_COOLDOWN'
  | 'AVATAR_UNKNOWN'
  | 'AVATAR_LOCKED'
  | 'EMAIL_TAKEN'
  | 'ALREADY_LINKED'
  | 'INVALID_RESET_CODE'
  | 'CONFIRMATION_REQUIRED'
  | 'INVALID_PASSWORD'
  | 'PROVIDER_NOT_CONFIGURED'
  | 'INVALID_IDENTITY_TOKEN'
  | 'PLAYER_NOT_FOUND'
  | 'CANNOT_TARGET_SELF'
  | 'NOT_ALLOWED'
  | 'ALREADY_FRIENDS'
  | 'FRIEND_LIMIT'
  | 'TOO_MANY_PENDING_REQUESTS'
  | 'REQUEST_NOT_FOUND'
  | 'NOT_FRIENDS'
  | 'BLOCK_LIMIT'
  | 'REPORT_LIMIT'
  | 'CLUB_NOT_FOUND'
  | 'CLUB_NAME_TAKEN'
  | 'CLUB_TAG_TAKEN'
  | 'CLUB_FULL'
  | 'ALREADY_IN_CLUB'
  | 'NOT_A_MEMBER'
  | 'INSUFFICIENT_ROLE'
  | 'TICKET_NOT_FOUND'
  | 'SUPPORT_LIMIT'
  | 'COUNTRY_UNKNOWN'
  | 'AGE_RESTRICTED'
  | 'NO_EMAIL'
  | 'EMAIL_ALREADY_VERIFIED'
  | 'INVALID_VERIFICATION_CODE'
  | 'CODE_RESEND_COOLDOWN'
  | 'MAINTENANCE'
  | 'BLOCKED'
  | 'RATE_LIMITED'
  | 'MESSAGE_NOT_FOUND'
  | 'MUTED'
  | 'STALE_PREFERENCES'
  | 'LAST_SIGN_IN_METHOD'
  | 'IDENTITY_LINKED_ELSEWHERE'
  | 'EXPORT_LIMIT'
  | 'EXPORT_NOT_FOUND'
  | 'ACCOUNT_SUSPENDED'
  | 'APPEAL_TOKEN_INVALID'
  | 'APPEAL_EXISTS'
  | 'DELETION_NOT_SCHEDULED'
  | 'DELETION_ALREADY_SCHEDULED';

// --------------------------------------------------------------- players ---

/** Short public id shown in the profile and used for search: `PV-` + 6 chars. */
export type PlayerId = string;
export const PLAYER_ID_PATTERN = /^PV-[0-9A-HJKMNP-TV-Z]{6}$/;

/** Rules enforced by the server (case-insensitive uniqueness). */
export const USERNAME_RULES = { min: 3, max: 24, pattern: '^[A-Za-z0-9_]+$', renameCooldownDays: 7 } as const;

export interface PlayerSummary {
  userId: string;
  playerId: PlayerId;
  username: string;
  avatar: string;
  level: number;
  /** ISO 3166-1 alpha-2, or `null` when not set. */
  country: string | null;
  /** `null` when the player hides their online status. */
  online: boolean | null;
}

/** Compact public identity for leaderboards and lists (`ProfileService.publicCard(userId)`). */
export interface PublicCard {
  userId: string;
  playerId: PlayerId;
  username: string;
  avatar: string;
  level: number;
  country: string | null;
}

export interface CountryView {
  /** ISO 3166-1 alpha-2 */
  code: string;
  name: string;
}
/** GET /v1/profile/countries (public) */
export interface CountriesResponse {
  countries: CountryView[];
}

export type OAuthProvider = 'google' | 'apple';

export interface PrivacySettings {
  showOnlineStatus: boolean;
  allowFriendRequests: 'EVERYONE' | 'NOBODY';
  allowInvites: 'EVERYONE' | 'FRIENDS' | 'NOBODY';
  /** Who may send direct messages. Default FRIENDS. */
  allowMessages: 'EVERYONE' | 'FRIENDS' | 'NOBODY';
  showInLeaderboards: boolean;
}
export type UpdatePrivacyRequest = Partial<PrivacySettings>;

/** GET /v1/profile/me */
export interface ProfileMeResponse {
  id: string;
  playerId: PlayerId;
  username: string;
  email: string | null;
  emailVerified: boolean;
  avatar: string;
  country: string | null;
  level: number;
  xp: number;
  isGuest: boolean;
  /** `false` until POST /v1/profile/setup: route the player to the create-profile screen. */
  profileCompleted: boolean;
  birthYear: number | null;
  hasPassword: boolean;
  linkedProviders: OAuthProvider[];
  createdAt: number;
  /** When the next rename is allowed; `null` = now. */
  usernameChangeAvailableAt: number | null;
  wallet: { balance: number; version: number };
  privacy: PrivacySettings;
  social: { friends: number; followers: number; following: number; pendingIncoming: number; unreadMessages: number };
  club: ClubBadge | null;
}

/** PATCH /v1/profile (at least one field) -> ProfileMeResponse. `country: null` clears it. */
export interface UpdateProfileRequest {
  avatar?: string;
  username?: string;
  country?: string | null;
}

/** POST /v1/profile/setup -> 200 ProfileMeResponse (sets `profileCompleted`). */
export interface ProfileSetupRequest {
  /** Optional when the current name should be kept (guests who already picked one). */
  username?: string;
  avatar: string;
  country?: string;
  /** Only the year is stored; must make the player 13 or older (else 400 `AGE_RESTRICTED`). */
  birthYear?: number;
}
export const MIN_PLAYER_AGE = 13;

/** GET /v1/profile/username-available?u= */
export interface UsernameAvailabilityResponse {
  username: string;
  available: boolean;
  reason: 'INVALID' | 'RESERVED' | 'PROFANITY' | 'TAKEN' | null;
}

/** `VIP`, `LEVEL:<n>` or `ITEM:<itemId>`; `null` = free. */
export type AvatarRequirement = 'VIP' | `LEVEL:${number}` | `ITEM:${string}`;
export interface AvatarView {
  id: string;
  name: string;
  requires: AvatarRequirement | null;
  unlocked: boolean;
}
/** GET /v1/profile/avatars */
export interface AvatarsResponse {
  selected: string;
  avatars: AvatarView[];
}

/** DELETE /v1/profile -> 204. Email accounts send `password`; others send `confirm`. */
export const DELETE_ACCOUNT_PHRASE = 'DELETE MY ACCOUNT';
export interface DeleteAccountRequest {
  password?: string;
  confirm?: typeof DELETE_ACCOUNT_PHRASE;
}

/** GET /v1/players/:playerIdOrUserId */
export interface PublicPlayerProfile extends PlayerSummary {
  createdAt: number;
  stats: {
    /** Computed from recent hand history (last 50 hands per player). */
    window: 'RECENT';
    handsPlayed: number;
    handsWon: number;
    biggestPot: number;
  };
  followers: number;
  following: number;
  club: ClubBadge | null;
  /** Only when viewer and player are friends. */
  friendship: { friendsSince: number; handsTogether: number; lastPlayedTogether: number | null } | null;
  relationship: {
    self: boolean;
    friend: boolean;
    /** Friend request state between viewer and player. */
    request: 'NONE' | 'OUTGOING' | 'INCOMING';
    following: boolean;
    followsYou: boolean;
    blocked: boolean;
    canInvite: boolean;
    canFriendRequest: boolean;
  };
}

/** GET /v1/players/recent: opponents from your last 50 hands (practice bots excluded), newest first. */
export interface RecentPlayer extends PlayerSummary {
  lastPlayedAt: number;
  tableName: string;
  handsTogether: number;
  /** Your net chips over the hands you shared (virtual chips, no cash value). */
  netVsThem: number;
  relationship: { friend: boolean; following: boolean; blocked: boolean };
}
export interface RecentPlayersResponse {
  players: RecentPlayer[];
}

/** GET /v1/players/search?q= (username prefix, min 2 chars, or exact Player ID) */
export interface PlayerSearchResponse {
  players: PlayerSummary[];
}

// -------------------------------------------------------- auth & sessions ---

/** POST /v1/auth/link-email (guest only) -> ProfileMeResponse */
export interface LinkEmailRequest {
  email: string;
  password: string;
}
/** POST /v1/auth/email/send-code -> 202 `{ sent: true, resendAvailableAt }` (60 s cooldown, 5 per hour). */
export interface SendVerificationCodeResponse {
  sent: true;
  resendAvailableAt: number;
  expiresAt: number;
}
/** POST /v1/auth/email/verify -> 200 ProfileMeResponse (6 digits, 15 min, 5 attempts). */
export interface VerifyEmailRequest {
  code: string;
}

/** POST /v1/auth/password/forgot -> 202 `{ accepted: true }` whether or not the address exists. */
export interface ForgotPasswordRequest {
  email: string;
}
/** POST /v1/auth/password/reset -> 204. Signs out every device. */
export interface ResetPasswordRequest {
  email: string;
  /** 6 digits, valid 15 minutes, single use, 5 attempts. */
  code: string;
  newPassword: string;
}
/** POST /v1/auth/oauth/google -> AuthResponse (game.contracts). 503 when not configured. */
export interface GoogleSignInRequest {
  idToken: string;
  nonce?: string;
}
/** POST /v1/auth/oauth/apple -> AuthResponse. `fullName` only on the first Apple sign-in. */
export interface AppleSignInRequest {
  identityToken: string;
  fullName?: { givenName?: string; familyName?: string };
  nonce?: string;
}

export interface SessionView {
  id: string;
  /** From the `x-device-name` header at sign-in. */
  deviceName: string;
  method: string;
  createdAt: number;
  lastUsedAt: number;
  current: boolean;
}
/** GET /v1/auth/sessions; DELETE /v1/auth/sessions/:id -> 204; POST /v1/auth/logout-all -> 204 */
export interface SessionsResponse {
  sessions: SessionView[];
}

// ---------------------------------------------------------------- social ---

export interface FriendView extends PlayerSummary {
  since: number;
}
export interface FriendRequestView {
  requestId: string;
  from: PlayerSummary;
  to: PlayerSummary;
  createdAt: number;
}
/** GET /v1/social/friends */
export interface FriendsResponse {
  friends: FriendView[];
  incoming: FriendRequestView[];
  outgoing: FriendRequestView[];
  max: number;
}
/** POST /v1/social/friends/requests -> 201. A request to someone who already asked you accepts theirs. */
export interface SendFriendRequest {
  /** userId or Player ID */
  target: string;
}
export interface SendFriendRequestResponse {
  status: 'PENDING' | 'ACCEPTED';
  request: FriendRequestView | null;
  friend: FriendView | null;
}
/** GET /v1/social/blocks */
export interface BlocksResponse {
  blocked: PlayerSummary[];
}
/** GET /v1/social/follows */
export interface FollowsResponse {
  following: PlayerSummary[];
  followers: PlayerSummary[];
  followingCount: number;
  followersCount: number;
}

export const REPORT_REASONS = ['CHEATING', 'ABUSIVE_CHAT', 'BAD_NAME', 'OTHER'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];
/** POST /v1/reports -> 201 */
export interface CreateReportRequest {
  /** userId or Player ID */
  targetUserId: string;
  reason: ReportReason;
  details?: string;
  tableId?: string;
  handId?: string;
}
export interface ReportReceipt {
  reportId: string;
  status: 'RECEIVED';
  createdAt: number;
}

// -------------------------------------------------------- direct messages ---

export const DM_MAX_LENGTH = 500;
export interface DirectMessageView {
  messageId: string;
  /** Per-conversation sequence, ascending: use for paging (`before`) and read marks (`upTo`). */
  seq: number;
  fromUserId: string;
  toUserId: string;
  /** Filtered text; '' when deleted. */
  text: string;
  deleted: boolean;
  clientMessageId: string;
  createdAt: number;
}
export interface ConversationView {
  /** The other player (online status respects their privacy). */
  player: PlayerSummary;
  lastMessage: DirectMessageView | null;
  unread: number;
  /** Highest seq the other player has read (for "seen" ticks). */
  theirReadUpTo: number;
  updatedAt: number;
}
/** GET /v1/messages/conversations */
export interface ConversationsResponse {
  conversations: ConversationView[];
  unreadTotal: number;
}
/** GET /v1/messages/:userId?before=<seq>&limit= (oldest first within the page) */
export interface MessageHistoryResponse {
  player: PlayerSummary;
  messages: DirectMessageView[];
  /** Pass as `before` for the previous page; `null` = start reached. */
  nextBefore: number | null;
  theirReadUpTo: number;
}
/** POST /v1/messages/:userId -> 201 DirectMessageView (same clientMessageId = same message). */
export interface SendDirectMessageRequest {
  clientMessageId: string;
  text: string;
}
/** POST /v1/messages/:userId/read -> 200 `{ upTo, unreadTotal }` */
export interface MarkReadRequest {
  upTo: number;
}
/** GET /v1/messages/unread */
export interface UnreadMessagesResponse {
  unreadTotal: number;
}
/** POST /v1/messages/:userId/:messageId/report -> 201 ReportReceipt (the message is attached). */
export interface ReportMessageRequest {
  reason: ReportReason;
  details?: string;
}

// ----------------------------------------------------------------- clubs ---

export const CLUB_ROLES = ['OWNER', 'ADMIN', 'MODERATOR', 'MEMBER'] as const;
export type ClubRole = (typeof CLUB_ROLES)[number];
export const CLUB_ICONS = ['spade', 'heart', 'diamond', 'club', 'crown', 'star', 'flame', 'shield', 'dice', 'chip'] as const;
export type ClubIcon = (typeof CLUB_ICONS)[number];
export const CLUB_MAX_MEMBERS = 50;

export interface ClubBadge {
  clubId: string;
  name: string;
  tag: string;
  icon: ClubIcon;
  role?: ClubRole;
}
export interface ClubSummary extends ClubBadge {
  description: string;
  visibility: 'PUBLIC' | 'PRIVATE';
  memberCount: number;
  maxMembers: number;
  createdAt: number;
}
export interface ClubMemberView extends PlayerSummary {
  role: ClubRole;
  joinedAt: number;
}
/** GET /v1/clubs/:id */
export interface ClubDetail extends ClubSummary {
  owner: PlayerSummary;
  members: ClubMemberView[];
  /** Viewer's role, or `null` when not a member. */
  myRole: ClubRole | null;
  /** Viewer has a pending join request. */
  myRequestPending: boolean;
  /** Only for MODERATOR and above. */
  pendingRequests: number | null;
}
/** POST /v1/clubs -> 201 ClubDetail */
export interface CreateClubRequest {
  name: string;
  tag: string;
  description?: string;
  icon: ClubIcon;
  visibility: 'PUBLIC' | 'PRIVATE';
  /** Retry key: same key returns the same club. */
  requestId?: string;
}
/** PATCH /v1/clubs/:id (ADMIN+) */
export type UpdateClubRequest = Partial<Pick<CreateClubRequest, 'description' | 'icon' | 'visibility'>>;
/** GET /v1/clubs?q=&limit= */
export interface ClubsResponse {
  clubs: ClubSummary[];
}
/** POST /v1/clubs/:id/join -> 200 */
export interface JoinClubResponse {
  status: 'JOINED' | 'PENDING';
}
export interface ClubJoinRequestView {
  player: PlayerSummary;
  requestedAt: number;
}
/** PATCH /v1/clubs/:id/members/:userId (OWNER may pass 'OWNER' to transfer ownership) */
export interface SetClubRoleRequest {
  role: ClubRole;
}
export interface ClubLeaderboardEntry {
  rank: number;
  player: PlayerSummary;
  role: ClubRole;
  /** Weekly score: net virtual chips won at cash/private tables in the last 7 days (never negative). */
  score: number;
  handsWon: number;
}
/** GET /v1/clubs/:id/leaderboard */
export interface ClubLeaderboardResponse {
  clubId: string;
  windowStart: number;
  windowEnd: number;
  entries: ClubLeaderboardEntry[];
}
/** GET /v1/clubs/:id/members?sort=role|online|activity&q= */
export interface ClubMemberDetail extends ClubMemberView {
  /** Last hand played or club chat message, else when they joined. */
  lastActiveAt: number;
  weeklyScore: number;
  weeklyHands: number;
}
export interface ClubMembersResponse {
  members: ClubMemberDetail[];
}

export interface ClubStatsWindow {
  handsPlayed: number;
  /** Sum of members' winning-hand profits at cash/private tables (virtual chips). */
  chipsWon: number;
  activeMembers: number;
}
/** GET /v1/clubs/:id/stats */
export interface ClubStatsResponse {
  clubId: string;
  createdAt: number;
  members: { total: number; online: number };
  weekly: ClubStatsWindow;
  /** Over the hand history the server keeps (each member's last 50 hands). */
  allTime: ClubStatsWindow;
  topMembers: ClubLeaderboardEntry[];
  mostActiveMember: { player: PlayerSummary; handsPlayed: number } | null;
  /** Club XP = 10 per hand played by members this week; level L needs 100 * (L-1)^2 XP. */
  level: { level: number; xp: number; levelStartXp: number; nextLevelXp: number };
  /** 1-based position in GET /v1/clubs/leaderboard. */
  globalRank: number;
  /** Oldest first, one entry per UTC day, today last. */
  trend: { day: string; handsPlayed: number; chipsWon: number }[];
}

// ------------------------------------------------------------ club chat ---

export const CLUB_CHAT_MAX_LENGTH = 500;
export type ClubSystemEvent = 'JOINED' | 'LEFT' | 'KICKED' | 'ROLE_CHANGED' | 'OWNER_CHANGED';
export interface ClubChatMessageView {
  messageId: string;
  seq: number;
  clubId: string;
  kind: 'TEXT' | 'SYSTEM';
  /** `null` for system messages. */
  from: { userId: string; username: string; avatar: string; role: ClubRole } | null;
  /** Filtered text; '' when deleted. System messages carry a readable line too. */
  text: string;
  system: { event: ClubSystemEvent; userId: string; role: ClubRole | null } | null;
  deleted: boolean;
  clientMessageId: string | null;
  createdAt: number;
}
/** GET /v1/clubs/:id/chat?before=<seq>&limit= (members only; oldest first within the page) */
export interface ClubChatHistoryResponse {
  messages: ClubChatMessageView[];
  nextBefore: number | null;
  pinned: ClubChatMessageView | null;
  /** When you are muted, until when. */
  mutedUntil: number | null;
}
/** POST /v1/clubs/:id/chat -> 201 ClubChatMessageView (same clientMessageId = same message). 403 MUTED when muted. */
export interface PostClubMessageRequest {
  clientMessageId: string;
  text: string;
}
/** PUT /v1/clubs/:id/chat/pinned (ADMIN+) `{ messageId: null }` unpins. */
export interface PinClubMessageRequest {
  messageId: string | null;
}
/** POST /v1/clubs/:id/members/:userId/mute (MODERATOR+, lower roles only); DELETE .../mute unmutes. */
export interface MuteClubMemberRequest {
  minutes: number;
}

/** GET /v1/clubs/leaderboard */
export interface ClubsLeaderboardResponse {
  windowStart: number;
  windowEnd: number;
  entries: { rank: number; club: ClubSummary; score: number }[];
}

// --------------------------------------------------------------- support ---

export interface FaqEntry {
  id: string;
  category: 'GENERAL' | 'CHIPS' | 'PURCHASES' | 'VIP' | 'FAIR_PLAY' | 'ACCOUNT';
  question: string;
  answer: string;
}
/** GET /v1/support/faq (public) */
export interface FaqResponse {
  entries: FaqEntry[];
}

export const TICKET_CATEGORIES = ['ACCOUNT', 'PURCHASES', 'GAMEPLAY', 'ABUSE', 'TECHNICAL', 'OTHER'] as const;
export type TicketCategory = (typeof TICKET_CATEGORIES)[number];
export type TicketStatus = 'OPEN' | 'ANSWERED' | 'CLOSED';
export interface SupportTicketView {
  ticketId: string;
  category: TicketCategory;
  subject: string;
  status: TicketStatus;
  messages: { from: 'PLAYER' | 'SUPPORT'; text: string; at: number }[];
  createdAt: number;
  updatedAt: number;
}
/** POST /v1/support/tickets -> 201 SupportTicketView */
export interface CreateTicketRequest {
  category: TicketCategory;
  subject: string;
  message: string;
  requestId?: string;
}
/** GET /v1/support/tickets */
export interface TicketsResponse {
  tickets: SupportTicketView[];
}
/** POST /v1/support/bugs -> 201 */
export interface CreateBugReportRequest {
  appVersion: string;
  device: string;
  description: string;
  /** Plain text, at most 10 KB (UTF-8). */
  logs?: string;
}
export interface BugReportReceipt {
  bugId: string;
  createdAt: number;
}

// ---------------------------------------------------------------- export ---

/** GET /v1/profile/export */
export interface AccountExport {
  exportedAt: number;
  profile: ProfileMeResponse;
  sessions: SessionView[];
  wallet: { balance: number; transactions: { id: string; type: string; amount: number; balanceAfter: number; reference: string; createdAt: number }[] };
  friends: FriendView[];
  following: PlayerSummary[];
  followers: PlayerSummary[];
  blocked: PlayerSummary[];
  club: ClubBadge | null;
  reportsFiled: { reportId: string; targetUserId: string; reason: ReportReason; details: string | null; createdAt: number }[];
  supportTickets: SupportTicketView[];
  bugReports: (BugReportReceipt & { appVersion: string; device: string; description: string })[];
}

// ------------------------------------------------------- socket (/game) ---

/**
 * Account events pushed to the `user:<id>` room on the /game namespace, with
 * the same envelope as game events: `tableId ''`, `sequence 0`, `private: true`.
 */
export const AccountServerEvents = {
  /** Someone sent you a friend request. */
  FriendRequest: 'friend:request',
  /** A friendship or request changed, or a friend came online / went offline. */
  FriendUpdate: 'friend:update',
  /** The account's email address was verified (all of the user's devices). */
  EmailVerified: 'account:email-verified',
  /** New direct message (to the recipient and the sender's other devices). */
  DmMessage: 'dm:message',
  /** The other player read up to `upTo`. */
  DmRead: 'dm:read',
  /** A message was deleted by its sender. */
  DmDeleted: 'dm:deleted',
  /** The other player is typing. */
  DmTyping: 'dm:typing',
  /** New club chat message (text or system), to online members. */
  ClubMessage: 'club:message',
  /** A club chat message was deleted (by its author or a moderator). */
  ClubMessageDeleted: 'club:message-deleted',
  /** The pinned announcement changed. */
  ClubPinned: 'club:pinned',
  /** New in-app notification. */
  NotificationNew: 'notification:new',
  /** Settings changed on another device. */
  PreferencesUpdated: 'preferences:updated',
} as const;
export type AccountServerEventName = (typeof AccountServerEvents)[keyof typeof AccountServerEvents];

export interface AccountEvent<T = unknown> {
  eventId: string;
  tableId: '';
  sequence: 0;
  private: true;
  serverTimestamp: number;
  type: AccountServerEventName;
  payload: T;
}

/** Client -> server on /game (ack `{ ok, error? }`). */
export const AccountClientEvents = {
  /** `{ toUserId }`, at most one every 2 s; delivered only if you may message them. */
  DmTyping: 'dm:typing',
} as const;

export interface DmMessageEventPayload {
  message: DirectMessageView;
}
export interface DmReadEventPayload {
  /** Who read. */
  userId: string;
  upTo: number;
}
export interface DmDeletedEventPayload {
  messageId: string;
  seq: number;
  /** The other participant of the conversation, from the receiver's point of view. */
  userId: string;
}
export interface ClubMessageEventPayload {
  message: ClubChatMessageView;
}
export interface ClubMessageDeletedEventPayload {
  clubId: string;
  messageId: string;
  seq: number;
}
export interface ClubPinnedEventPayload {
  clubId: string;
  message: ClubChatMessageView | null;
}

export interface DmTypingEventPayload {
  userId: string;
}

export interface FriendRequestEventPayload {
  request: FriendRequestView;
}
export type FriendUpdateKind = 'ACCEPTED' | 'DECLINED' | 'CANCELLED' | 'REMOVED' | 'ONLINE' | 'OFFLINE';
export interface FriendUpdateEventPayload {
  kind: FriendUpdateKind;
  /** The other player. */
  userId: string;
  /** For ACCEPTED / ONLINE / OFFLINE. */
  friend: FriendView | null;
  /** For DECLINED / CANCELLED. */
  requestId: string | null;
}

export interface EmailVerifiedEventPayload {
  email: string;
  verifiedAt: number;
}

// ------------------------------------------------------------ app config ---

/** GET /v1/app/config?platform=android|ios&version=1.2.3 (public) */
export interface AppConfigResponse {
  platform: 'android' | 'ios';
  minSupportedVersion: string;
  latestVersion: string;
  /** The given version is below `minSupportedVersion`. */
  updateRequired: boolean;
  /** The given version is below `latestVersion`. */
  updateRecommended: boolean;
  storeUrl: string;
  maintenance: { active: boolean; message: string; until: number | null };
  featureFlags: Record<string, boolean>;
  serverTime: number;
}

// ---------------------------------------------------------- notifications ---

export const NOTIFICATION_CATEGORIES = ['FRIENDS', 'INVITES', 'MESSAGES', 'TOURNAMENTS', 'REWARDS', 'PURCHASES', 'CLUBS', 'NEWS', 'SYSTEM'] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];
/** Android notification channels the app must create. */
export const ANDROID_CHANNELS = ['default', 'game', 'social'] as const;
export type AndroidChannel = (typeof ANDROID_CHANNELS)[number];

export interface NotificationView {
  id: string;
  /** e.g. FRIEND_REQUEST, FRIEND_ACCEPTED, INVITE_RECEIVED, DM_RECEIVED, CLUB_JOIN_REQUEST, CLUB_JOIN_APPROVED, CLUB_MENTION, DAILY_REWARD_READY, PURCHASE_GRANTED, TOURNAMENT_STARTING */
  type: string;
  category: NotificationCategory;
  title: string;
  body: string;
  /** String values only (FCM data payload rules); e.g. deep-link ids. */
  data: Record<string, string>;
  read: boolean;
  createdAt: number;
}
/** GET /v1/notifications?cursor=&limit= (newest first) */
export interface NotificationsResponse {
  items: NotificationView[];
  nextCursor: string | null;
  unreadCount: number;
}
/** POST /v1/notifications/read -> 200 `{ unreadCount }` */
export interface MarkNotificationsReadRequest {
  ids?: string[];
  all?: boolean;
}
/** POST /v1/notifications/devices -> 201; DELETE /v1/notifications/devices/:token -> 204 */
export interface RegisterDeviceRequest {
  token: string;
  platform: 'android' | 'ios';
  appVersion: string;
}
export interface NotificationPreferences {
  categories: Record<NotificationCategory, boolean>;
  quietHours: {
    enabled: boolean;
    /** Minutes after local midnight, 0..1439. A window may wrap midnight (22:00-07:00). */
    startMinute: number;
    endMinute: number;
    /** Local time = UTC + offset (e.g. +120 for UTC+2). */
    tzOffsetMinutes: number;
  };
}
/** GET / PATCH /v1/notifications/preferences (PATCH is partial). SYSTEM cannot be turned off. */
export type UpdateNotificationPreferencesRequest = {
  categories?: Partial<Record<NotificationCategory, boolean>>;
  quietHours?: Partial<NotificationPreferences['quietHours']>;
};
export interface NotificationNewEventPayload {
  notification: NotificationView;
  unreadCount: number;
}

// --------------------------------------------------------------- settings ---

export const SUPPORTED_LANGUAGES = ['en', 'es', 'fr', 'de', 'it', 'pt', 'pt-BR', 'nl', 'pl', 'ru', 'tr', 'ar', 'hi', 'id', 'th', 'vi', 'ja', 'ko', 'zh-Hans', 'zh-Hant'] as const;
export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

export interface UserPreferences {
  audio: { sfx: boolean; sfxVolume: number; music: boolean; musicVolume: number };
  gameplay: {
    haptics: boolean;
    animationQuality: 'HIGH' | 'BALANCED' | 'LOW';
    fourColorDeck: boolean;
    confirmAllIn: boolean;
    autoMuck: boolean;
    showBigBlinds: boolean;
    autoRebuyDefault: boolean;
    autoTopUpDefault: boolean;
    tableTheme: string | null;
  };
  /** BCP-47, one of SUPPORTED_LANGUAGES. */
  language: SupportedLanguage;
  /** Server time of the last change (epoch ms); 0 = defaults. */
  updatedAt: number;
}
/**
 * PATCH /v1/profile/preferences: partial deep merge. Send the `updatedAt` you
 * last saw; if the server has a newer value you get 409 `STALE_PREFERENCES`
 * with `current` (merge and retry). Other devices get `preferences:updated`.
 */
export interface UpdatePreferencesRequest {
  audio?: Partial<UserPreferences['audio']>;
  gameplay?: Partial<UserPreferences['gameplay']>;
  language?: SupportedLanguage;
  updatedAt?: number;
}
export interface PreferencesUpdatedEventPayload {
  preferences: UserPreferences;
}

/** POST /v1/profile/export-requests -> 201 (3 per day); GET /v1/profile/export-requests/:id -> AccountExport (attachment). */
export interface ExportRequestView {
  requestId: string;
  status: 'READY';
  requestedAt: number;
  readyAt: number;
  /** The file is kept until then (24 h). */
  expiresAt: number;
  downloadPath: string;
}

export type SignInMethod = 'password' | OAuthProvider;
/** GET /v1/profile/account */
export interface AccountSummaryResponse {
  playerId: PlayerId;
  email: string | null;
  emailVerified: boolean;
  isGuest: boolean;
  linkedProviders: SignInMethod[];
  createdAt: number;
  sessionsCount: number;
  canDelete: boolean;
  /** Set while the account is in the deletion grace period (see moderation.contracts.ts). */
  pendingDeletion: { scheduledAt: number; deleteAt: number } | null;
}
/** POST /v1/auth/link/google | /v1/auth/link/apple (signed in) -> AccountSummaryResponse. 409 IDENTITY_LINKED_ELSEWHERE. */
export interface LinkGoogleRequest {
  idToken: string;
  nonce?: string;
}
export interface LinkAppleRequest {
  identityToken: string;
  nonce?: string;
}
/** DELETE /v1/auth/link/:provider -> AccountSummaryResponse; 409 LAST_SIGN_IN_METHOD. */
