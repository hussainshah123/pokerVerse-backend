import { HttpStatus, Injectable } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Subject } from 'rxjs';
import type { AppealView, ModerationCategory, SuspensionView } from '../../contracts/moderation.contracts.js';
import { accountError } from '../../common/account-errors.js';
import { UsersRepository } from './users.repository.js';

export const MAX_SUSPENSION_HOURS = 90 * 24;

export interface SuspensionRecord {
  suspensionId: string;
  userId: string;
  category: ModerationCategory;
  reason: string;
  startedAt: number;
  until: number | null;
  by: string;
  reportIds: string[];
  liftedAt: number | null;
  liftReason: string | null;
  /** sha256 of the appeal token; the token itself is only ever handed to the player. */
  appealTokenHash: string;
  appeal: (AppealView & { suspensionId: string }) | null;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/**
 * Account suspensions and bans (spec §17.3: human review, no automatic
 * permanent bans). Lives in UsersModule so AuthService can enforce it at
 * sign-in without an import cycle; the moderation module drives it.
 *
 * A suspended account keeps its data but `UsersRepository.findById` no longer
 * returns it, so its access tokens stop working at once (JwtAuth loads the
 * user per request). Temporary suspensions lift themselves when they expire.
 */
@Injectable()
export class SuspensionsService {
  private readonly records: SuspensionRecord[] = [];
  /** userId → suspended / lifted (moderation module revokes sessions, notifies). */
  readonly changes = new Subject<{ userId: string; suspended: boolean; record: SuspensionRecord }>();
  now: () => number = Date.now;

  constructor(private readonly users: UsersRepository) {}

  suspend(input: {
    userId: string;
    category: ModerationCategory;
    reason: string;
    durationHours: number | null;
    by: string;
    reportIds?: string[];
  }): SuspensionRecord {
    const current = this.active(input.userId);
    if (current) this.lift(input.userId, 'Replaced by a new suspension', false);
    const now = this.now();
    const hours = input.durationHours === null ? null : Math.min(Math.max(1, input.durationHours), MAX_SUSPENSION_HOURS);
    const rec: SuspensionRecord = {
      suspensionId: randomUUID(),
      userId: input.userId,
      category: input.category,
      reason: input.reason,
      startedAt: now,
      until: hours === null ? null : now + hours * 3_600_000,
      by: input.by,
      reportIds: input.reportIds ?? [],
      liftedAt: null,
      liftReason: null,
      appealTokenHash: '',
      appeal: null,
    };
    this.records.push(rec);
    this.users.setStatus(input.userId, 'SUSPENDED');
    this.changes.next({ userId: input.userId, suspended: true, record: rec });
    return rec;
  }

  lift(userId: string, reason: string, emit = true): SuspensionRecord | null {
    const rec = this.records.find((r) => r.userId === userId && r.liftedAt === null);
    if (!rec) return null;
    rec.liftedAt = this.now();
    rec.liftReason = reason;
    this.users.setStatus(userId, 'ACTIVE');
    if (emit) this.changes.next({ userId, suspended: false, record: rec });
    return rec;
  }

  /** The suspension in force, lifting it first when it has expired. */
  active(userId: string): SuspensionRecord | null {
    const rec = this.records.find((r) => r.userId === userId && r.liftedAt === null) ?? null;
    if (rec && rec.until !== null && rec.until <= this.now()) {
      this.lift(userId, 'Expired');
      return null;
    }
    return rec;
  }

  history(userId: string): SuspensionRecord[] {
    return this.records.filter((r) => r.userId === userId).slice().reverse();
  }

  count(userId: string): number {
    return this.records.filter((r) => r.userId === userId).length;
  }

  /**
   * Sign-in gate: throws 403 ACCOUNT_SUSPENDED with the player-facing view and
   * a fresh appeal token. Call only after the credentials were proven valid,
   * so it reveals nothing to someone who doesn't own the account.
   */
  assertNotSuspended(userId: string): void {
    const rec = this.active(userId);
    if (!rec) return;
    const token = randomBytes(24).toString('base64url');
    rec.appealTokenHash = sha256(token);
    throw accountError(HttpStatus.FORBIDDEN, 'ACCOUNT_SUSPENDED', rec.until === null ? 'This account has been banned' : 'This account is suspended', {
      suspension: this.view(rec),
      appealToken: token,
    });
  }

  findByAppealToken(token: string): SuspensionRecord | null {
    if (!token || token.length > 128) return null;
    const h = sha256(token);
    const rec = this.records.find((r) => r.appealTokenHash === h) ?? null;
    if (rec && rec.liftedAt !== null && rec.appeal?.status !== 'OVERTURNED') return rec; // still show the outcome
    return rec;
  }

  allRecords(): SuspensionRecord[] {
    return this.records;
  }

  view(rec: SuspensionRecord): SuspensionView {
    const appeal = rec.appeal ? { ...rec.appeal } : null;
    if (appeal) delete (appeal as { suspensionId?: string }).suspensionId;
    return {
      suspensionId: rec.suspensionId,
      category: rec.category,
      reason: rec.reason,
      startedAt: rec.startedAt,
      until: rec.until,
      permanent: rec.until === null,
      appeal,
      canAppeal: rec.liftedAt === null && rec.appeal === null,
    };
  }
}
