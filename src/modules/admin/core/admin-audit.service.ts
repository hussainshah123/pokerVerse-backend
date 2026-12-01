import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Subject } from 'rxjs';
import type { AdminAuditEntry, AdminRole, AuditQuery, AuditTargetType, Page } from '../../../contracts/admin.contracts.js';
import { paginate } from './pagination.js';

export const MAX_AUDIT_ENTRIES = 20_000;

/** Who did it: an admin principal, or a system/player label for events that aren't admin actions. */
export interface AuditActor {
  id: string;
  email: string;
  role: AdminRole | null;
  ip?: string | null;
}

export interface AuditInput {
  action: string;
  targetType: AuditTargetType;
  targetId?: string | null;
  reason?: string | null;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
}

/**
 * The one admin audit log (spec §16: actor, timestamp, reason, before/after).
 * Every mutating admin action lands here, moderation actions included.
 * Append-only, in memory (target table `admin_audit_log`).
 */
@Injectable()
export class AdminAuditService {
  private readonly entries: AdminAuditEntry[] = [];
  readonly appended = new Subject<AdminAuditEntry>();
  now: () => number = Date.now;

  record(actor: AuditActor, input: AuditInput): AdminAuditEntry {
    const entry: AdminAuditEntry = {
      id: randomUUID(),
      at: this.now(),
      actorId: actor.id,
      actor: actor.email,
      actorRole: actor.role,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId ?? null,
      reason: input.reason ?? null,
      before: input.before ?? null,
      after: input.after ?? null,
      ip: actor.ip ?? null,
    };
    this.entries.push(entry);
    if (this.entries.length > MAX_AUDIT_ENTRIES) this.entries.shift();
    this.appended.next(entry);
    return entry;
  }

  /** Newest first. */
  list(q: AuditQuery & { limit: number }): Page<AdminAuditEntry> {
    const matches = this.entries
      .filter(
        (e) =>
          (!q.actor || e.actor === q.actor || e.actorId === q.actor) &&
          (!q.action || e.action.startsWith(q.action)) &&
          (!q.target || e.targetId === q.target) &&
          (!q.targetType || e.targetType === q.targetType),
      )
      .reverse();
    return paginate(matches, q.limit, q.cursor, (e) => e.id);
  }

  /** Entries matching a predicate, newest first (moderation slice, player detail). */
  where(pred: (e: AdminAuditEntry) => boolean, limit = 200): AdminAuditEntry[] {
    const out: AdminAuditEntry[] = [];
    for (let i = this.entries.length - 1; i >= 0 && out.length < limit; i--) if (pred(this.entries[i])) out.push(this.entries[i]);
    return out;
  }
}
