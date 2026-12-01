/**
 * PokerVerse moderation & safety contracts (v1): suspensions, appeals, the
 * moderation queue (admin) and the account-deletion grace period.
 * Copied to the app by `npm run contracts:sync`.
 */

export type ModerationCategory = 'CHEATING' | 'COLLUSION' | 'ABUSIVE_CHAT' | 'BAD_NAME' | 'SPAM' | 'FRAUD' | 'OTHER';

/** What a player sees about their own suspension. */
export interface SuspensionView {
  suspensionId: string;
  category: ModerationCategory;
  /** Player-facing explanation. */
  reason: string;
  startedAt: number;
  /** Epoch ms; null = permanent ban. */
  until: number | null;
  permanent: boolean;
  appeal: AppealView | null;
  /** True while an appeal can still be filed (one per suspension). */
  canAppeal: boolean;
}

/**
 * 403 body for sign-in / refresh while suspended:
 * { statusCode: 403, code: 'ACCOUNT_SUSPENDED', message, suspension, appealToken }.
 * `appealToken` lets the signed-out app file and track one appeal.
 */
export interface AccountSuspendedError {
  statusCode: 403;
  code: 'ACCOUNT_SUSPENDED';
  message: string;
  suspension: SuspensionView;
  appealToken: string;
}

export type AppealStatus = 'PENDING' | 'UPHELD' | 'OVERTURNED';

export interface AppealView {
  appealId: string;
  status: AppealStatus;
  message: string;
  createdAt: number;
  decidedAt: number | null;
  /** Reviewer's note shown to the player. */
  response: string | null;
}

/** POST /v1/moderation/appeals (public) */
export interface CreateAppealRequest {
  appealToken: string;
  /** 20–1000 chars */
  message: string;
}

/** GET /v1/moderation/appeals/status?appealToken= (public) → SuspensionView */

// ------------------------------------------------------------- my reports --

export type ReportStatusView = 'RECEIVED' | 'UNDER_REVIEW' | 'ACTION_TAKEN' | 'NO_ACTION';

/** GET /v1/reports/mine */
export interface MyReportView {
  reportId: string;
  targetUsername: string;
  reason: string;
  status: ReportStatusView;
  createdAt: number;
}

// ------------------------------------------------- account deletion grace --

export const DELETION_GRACE_DAYS = 7;

/** POST /v1/profile/deletion {password? | confirm} → schedules; GET/DELETE (cancel) same path. */
export interface DeletionScheduleView {
  scheduledAt: number;
  /** When the account will actually be deleted (epoch ms). */
  deleteAt: number;
}

// ---------------------------------------------------------- admin (queue) --

export type ModerationAction = 'DISMISS' | 'WARN' | 'SUSPEND' | 'BAN';

export interface QueueItemView {
  targetUserId: string;
  targetUsername: string;
  targetPlayerId: string;
  /** Open reports against this player. */
  openReports: number;
  distinctReporters: number;
  reasons: Record<string, number>;
  /** Higher first: distinct reporters in 24 h, severity, repeat offences. */
  priority: number;
  lastReportAt: number;
  priorSuspensions: number;
  currentlySuspended: boolean;
}

export interface ResolveReportsRequest {
  action: ModerationAction;
  category: ModerationCategory;
  /** Player-facing reason (required for WARN/SUSPEND/BAN). */
  reason?: string;
  /** SUSPEND only: 1 h – 90 days. */
  durationHours?: number;
  /** Internal note for the audit log. */
  note?: string;
  /** Default: all open reports against the target. */
  reportIds?: string[];
}

export interface DecideAppealRequest {
  decision: 'UPHOLD' | 'OVERTURN';
  response: string;
}

export interface AuditEntry {
  id: string;
  at: number;
  actor: string;
  action: string;
  targetUserId: string | null;
  details: Record<string, unknown>;
}
