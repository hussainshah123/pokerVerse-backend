import { HttpStatus, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { CreateReportRequest, ReportReason, ReportReceipt } from '../../contracts/accounts.contracts.js';
import { accountError } from '../../common/account-errors.js';
import type { User } from '../users/users.repository.js';
import { PlayerDirectory } from './player-directory.service.js';

export const REPORTS_PER_HOUR = 10;
const DEDUPE_MS = 24 * 60 * 60 * 1000;

export interface PlayerReport {
  reportId: string;
  reporterId: string;
  targetUserId: string;
  reason: ReportReason;
  details: string | null;
  tableId: string | null;
  handId: string | null;
  /** Reported direct message, with its text as it was when reported. */
  messageId: string | null;
  messageText: string | null;
  /** OPEN → ACTIONED (warned/suspended/banned) or DISMISSED by a moderator. REVIEWED kept for compatibility. */
  status: 'OPEN' | 'REVIEWED' | 'ACTIONED' | 'DISMISSED';
  resolvedAt?: number;
  createdAt: number;
}

/**
 * Player reports, stored for the moderation queue (spec §14.3). Kept after
 * either account is deleted: they are moderation evidence and hold no
 * personal data beyond user ids and the reporter's own text.
 */
@Injectable()
export class ReportsService {
  private readonly reports: PlayerReport[] = [];
  now: () => number = Date.now;

  constructor(private readonly directory: PlayerDirectory) {}

  create(reporter: User, input: CreateReportRequest, evidence?: { messageId: string; messageText: string }): ReportReceipt {
    const target = this.directory.require(input.targetUserId, reporter.id);
    const now = this.now();
    // Same reporter, target and reason within a day: a retry or a repeat; one report is enough.
    const dup = this.reports.find(
      (r) =>
        r.reporterId === reporter.id &&
        r.targetUserId === target.id &&
        r.reason === input.reason &&
        r.messageId === (evidence?.messageId ?? null) &&
        now - r.createdAt < DEDUPE_MS,
    );
    if (dup) return receipt(dup);
    const lastHour = this.reports.filter((r) => r.reporterId === reporter.id && now - r.createdAt < 60 * 60 * 1000).length;
    if (lastHour >= REPORTS_PER_HOUR) throw accountError(HttpStatus.TOO_MANY_REQUESTS, 'REPORT_LIMIT', 'Too many reports, try again later');
    const r: PlayerReport = {
      reportId: randomUUID(),
      reporterId: reporter.id,
      targetUserId: target.id,
      reason: input.reason,
      details: input.details ?? null,
      tableId: input.tableId ?? null,
      handId: input.handId ?? null,
      messageId: evidence?.messageId ?? null,
      messageText: evidence?.messageText ?? null,
      status: 'OPEN',
      createdAt: now,
    };
    this.reports.push(r);
    return receipt(r);
  }

  /** Moderation queue (admin side, later): newest first. */
  list(filter: { status?: PlayerReport['status']; targetUserId?: string } = {}): PlayerReport[] {
    return this.reports
      .filter((r) => (!filter.status || r.status === filter.status) && (!filter.targetUserId || r.targetUserId === filter.targetUserId))
      .slice()
      .reverse()
      .map((r) => ({ ...r }));
  }

  filedBy(userId: string): PlayerReport[] {
    return this.list().filter((r) => r.reporterId === userId);
  }

  setStatus(reportId: string, status: PlayerReport['status']): boolean {
    const r = this.reports.find((x) => x.reportId === reportId);
    if (r) {
      r.status = status;
      if (status !== 'OPEN') r.resolvedAt = this.now();
    }
    return !!r;
  }

  get(reportId: string): PlayerReport | null {
    const r = this.reports.find((x) => x.reportId === reportId);
    return r ? { ...r } : null;
  }
}

function receipt(r: PlayerReport): ReportReceipt {
  return { reportId: r.reportId, status: 'RECEIVED', createdAt: r.createdAt };
}
