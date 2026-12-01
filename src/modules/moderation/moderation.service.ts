import { HttpStatus, Injectable, Logger, NotFoundException, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  AuditEntry,
  DecideAppealRequest,
  MyReportView,
  QueueItemView,
  ResolveReportsRequest,
  SuspensionView,
} from '../../contracts/moderation.contracts.js';
import { accountError } from '../../common/account-errors.js';
import { AdminAuditService, type AuditActor } from '../admin/core/admin-audit.service.js';
import { AuthService } from '../auth/auth.service.js';
import { NotificationBus } from '../realtime/notification-bus.js';
import { UserNotifier } from '../realtime/user-notifier.service.js';
import { ReportsService, type PlayerReport } from '../social/reports.service.js';
import { SuspensionsService, type SuspensionRecord } from '../users/suspensions.service.js';
import { UsersRepository, type User } from '../users/users.repository.js';

const DAY = 24 * 3_600_000;
const SEVERITY: Record<string, number> = { CHEATING: 3, ABUSIVE_CHAT: 2, BAD_NAME: 1, OTHER: 1 };

/**
 * Moderation queue (spec §14.3, §17.3): reports grouped per reported player
 * and ranked, moderator actions (dismiss / warn / suspend / ban), appeals and
 * an audit log. Every action is taken by a human — nothing here bans
 * automatically.
 */
@Injectable()
export class ModerationService implements OnModuleInit {
  private readonly log = new Logger(ModerationService.name);
  now: () => number = Date.now;

  constructor(
    private readonly reports: ReportsService,
    private readonly suspensions: SuspensionsService,
    private readonly users: UsersRepository,
    private readonly auth: AuthService,
    private readonly notifier: UserNotifier,
    private readonly bus: NotificationBus,
    private readonly audit: AdminAuditService,
  ) {}

  onModuleInit(): void {
    // A suspension ends every session at once (tokens, sockets); a lift tells the player.
    this.suspensions.changes.subscribe(({ userId, suspended, record }) => {
      if (suspended) {
        this.auth.logoutAll(userId).catch((e: unknown) => this.log.warn(`logoutAll failed: ${String(e)}`));
        this.notifier.disconnectUser(userId);
      } else {
        this.bus.notify(userId, {
          type: 'ACCOUNT_RESTORED',
          category: 'SYSTEM',
          title: 'Your account is active again',
          body: record.liftReason === 'Expired' ? 'Your suspension has ended. Please play fair.' : 'Your suspension was lifted.',
        });
      }
    });
  }

  // ------------------------------------------------------------- queue ----

  queue(): QueueItemView[] {
    const open = this.reports.list({ status: 'OPEN' });
    const byTarget = new Map<string, PlayerReport[]>();
    for (const r of open) byTarget.set(r.targetUserId, [...(byTarget.get(r.targetUserId) ?? []), r]);
    const now = this.now();
    const items: QueueItemView[] = [];
    for (const [targetUserId, rs] of byTarget) {
      const u = this.users.findAnyById(targetUserId);
      const reasons: Record<string, number> = {};
      for (const r of rs) reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;
      const reporters = new Set(rs.map((r) => r.reporterId));
      const recentReporters = new Set(rs.filter((r) => now - r.createdAt < DAY).map((r) => r.reporterId));
      const severity = Math.max(...rs.map((r) => SEVERITY[r.reason] ?? 1));
      const prior = this.suspensions.count(targetUserId);
      items.push({
        targetUserId,
        targetUsername: u?.username ?? 'deleted',
        targetPlayerId: u?.playerId ?? '',
        openReports: rs.length,
        distinctReporters: reporters.size,
        reasons,
        priority: recentReporters.size * 10 + reporters.size * 3 + severity * 5 + prior * 8,
        lastReportAt: Math.max(...rs.map((r) => r.createdAt)),
        priorSuspensions: prior,
        currentlySuspended: !!this.suspensions.active(targetUserId),
      });
    }
    return items.sort((a, b) => b.priority - a.priority || b.lastReportAt - a.lastReportAt);
  }

  userCase(targetUserId: string) {
    const u = this.users.findAnyById(targetUserId);
    if (!u) throw new NotFoundException('Player not found');
    return {
      user: { userId: u.id, username: u.username, playerId: u.playerId, status: u.status, createdAt: u.createdAt.getTime(), isGuest: u.isGuest },
      reports: this.reports.list({ targetUserId }),
      suspensions: this.suspensions.history(targetUserId).map((r) => ({ ...this.suspensions.view(r), by: r.by, liftedAt: r.liftedAt, liftReason: r.liftReason })),
      audit: this.auditLog(50, targetUserId),
    };
  }

  // ----------------------------------------------------------- actions ----

  resolve(targetUserId: string, req: ResolveReportsRequest, actor: AuditActor): { action: string; reportsResolved: number; suspension: SuspensionView | null } {
    const u = this.users.findAnyById(targetUserId);
    if (!u) throw new NotFoundException('Player not found');
    const open = this.reports.list({ targetUserId, status: 'OPEN' });
    const ids = req.reportIds?.length ? open.filter((r) => req.reportIds!.includes(r.reportId)).map((r) => r.reportId) : open.map((r) => r.reportId);
    if (req.action !== 'DISMISS' && !req.reason?.trim()) {
      throw accountError(HttpStatus.BAD_REQUEST, 'CONFIRMATION_REQUIRED', 'A player-facing reason is required');
    }
    let rec: SuspensionRecord | null = null;
    if (req.action === 'WARN') {
      this.bus.notify(targetUserId, {
        type: 'MODERATION_WARNING',
        category: 'SYSTEM',
        title: 'Warning from PokerVerse moderators',
        body: req.reason!.trim(),
      });
    } else if (req.action === 'SUSPEND' || req.action === 'BAN') {
      if (req.action === 'SUSPEND' && !req.durationHours) {
        throw accountError(HttpStatus.BAD_REQUEST, 'CONFIRMATION_REQUIRED', 'durationHours is required for SUSPEND');
      }
      rec = this.suspensions.suspend({
        userId: targetUserId,
        category: req.category,
        reason: req.reason!.trim(),
        durationHours: req.action === 'BAN' ? null : req.durationHours!,
        by: actor.email,
        reportIds: ids,
      });
    }
    const status = req.action === 'DISMISS' ? 'DISMISSED' : 'ACTIONED';
    for (const id of ids) this.reports.setStatus(id, status);
    // Reporters hear back, without details about the other player.
    if (status === 'ACTIONED') {
      const reporters = new Set(open.filter((r) => ids.includes(r.reportId)).map((r) => r.reporterId));
      for (const reporterId of reporters) {
        this.bus.notify(reporterId, {
          type: 'REPORT_ACTIONED',
          category: 'SYSTEM',
          title: 'Thanks for your report',
          body: 'We reviewed a player you reported and took action. Thank you for keeping PokerVerse fair.',
        });
      }
    }
    this.record(actor, `REPORTS_${req.action}`, targetUserId, {
      category: req.category,
      reason: req.reason ?? null,
      durationHours: req.durationHours ?? null,
      reportIds: ids,
      note: req.note ?? null,
    });
    return { action: req.action, reportsResolved: ids.length, suspension: rec ? this.suspensions.view(rec) : null };
  }

  unsuspend(targetUserId: string, note: string, actor: AuditActor): { lifted: boolean } {
    const rec = this.suspensions.lift(targetUserId, note || 'Lifted by a moderator');
    this.record(actor, 'UNSUSPEND', targetUserId, { note });
    return { lifted: !!rec };
  }

  // ----------------------------------------------------------- appeals ----

  appealStatus(token: string): SuspensionView {
    const rec = this.suspensions.findByAppealToken(token);
    if (!rec) throw accountError(HttpStatus.UNAUTHORIZED, 'APPEAL_TOKEN_INVALID', 'This appeal link is invalid or expired');
    return this.suspensions.view(rec);
  }

  createAppeal(token: string, message: string): SuspensionView {
    const rec = this.suspensions.findByAppealToken(token);
    if (!rec || rec.liftedAt !== null) throw accountError(HttpStatus.UNAUTHORIZED, 'APPEAL_TOKEN_INVALID', 'This appeal link is invalid or expired');
    if (rec.appeal) throw accountError(HttpStatus.CONFLICT, 'APPEAL_EXISTS', 'An appeal was already filed for this suspension');
    rec.appeal = {
      appealId: randomUUID(),
      suspensionId: rec.suspensionId,
      status: 'PENDING',
      message: message.trim(),
      createdAt: this.now(),
      decidedAt: null,
      response: null,
    };
    this.record({ id: rec.userId, email: `user:${rec.userId}`, role: null }, 'APPEAL_FILED', rec.userId, { appealId: rec.appeal.appealId });
    return this.suspensions.view(rec);
  }

  appeals(status?: 'PENDING' | 'UPHELD' | 'OVERTURNED') {
    return this.suspensions
      .allRecords()
      .filter((r) => r.appeal && (!status || r.appeal.status === status))
      .map((r) => {
        const u = this.users.findAnyById(r.userId);
        return { ...r.appeal!, userId: r.userId, username: u?.username ?? 'deleted', suspension: this.suspensions.view(r) };
      })
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  decideAppeal(appealId: string, req: DecideAppealRequest, actor: AuditActor) {
    const rec = this.suspensions.allRecords().find((r) => r.appeal?.appealId === appealId);
    if (!rec?.appeal) throw new NotFoundException('Appeal not found');
    if (rec.appeal.status !== 'PENDING') throw accountError(HttpStatus.CONFLICT, 'APPEAL_EXISTS', 'This appeal was already decided');
    rec.appeal.status = req.decision === 'OVERTURN' ? 'OVERTURNED' : 'UPHELD';
    rec.appeal.decidedAt = this.now();
    rec.appeal.response = req.response.trim();
    if (req.decision === 'OVERTURN') this.suspensions.lift(rec.userId, 'Appeal accepted');
    this.record(actor, `APPEAL_${rec.appeal.status}`, rec.userId, { appealId, response: rec.appeal.response });
    return this.suspensions.view(rec);
  }

  usernameOf(userId: string): string | null {
    return this.users.findAnyIncludingDeleted(userId)?.username ?? null;
  }

  // ----------------------------------------------------- player's view ----

  myReports(user: User): MyReportView[] {
    return this.reports.filedBy(user.id).map((r) => ({
      reportId: r.reportId,
      targetUsername: this.users.findAnyById(r.targetUserId)?.username ?? 'Deleted player',
      reason: r.reason,
      status: r.status === 'OPEN' ? 'UNDER_REVIEW' : r.status === 'DISMISSED' ? 'NO_ACTION' : 'ACTION_TAKEN',
      createdAt: r.createdAt,
    }));
  }

  /** Moderation slice of the central admin audit log, newest first. */
  auditLog(limit = 200, targetUserId?: string): AuditEntry[] {
    return this.audit
      .where((e) => e.after?.moderation === true && (!targetUserId || e.targetId === targetUserId), limit)
      .map((e) => {
        const { moderation: _m, ...details } = e.after ?? {};
        return { id: e.id, at: e.at, actor: e.actor, action: e.action, targetUserId: e.targetId, details };
      });
  }

  /** Into the one admin audit log (marked `moderation: true` for the slice above). */
  private record(actor: AuditActor, action: string, targetUserId: string | null, details: Record<string, unknown>): void {
    const reason = typeof details.reason === 'string' ? details.reason : typeof details.note === 'string' ? details.note : typeof details.response === 'string' ? details.response : null;
    this.audit.record(actor, { action, targetType: 'PLAYER', targetId: targetUserId, reason, after: { moderation: true, ...details } });
  }
}
