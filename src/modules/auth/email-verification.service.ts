import { HttpStatus, Injectable } from '@nestjs/common';
import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import {
  AccountServerEvents,
  type EmailVerifiedEventPayload,
  type SendVerificationCodeResponse,
} from '../../contracts/accounts.contracts.js';
import { accountError } from '../../common/account-errors.js';
import { UserNotifier } from '../realtime/user-notifier.service.js';
import { UsersRepository, type User } from '../users/users.repository.js';
import { MailService } from './mail.service.js';

export const VERIFY_CODE_TTL_MS = 15 * 60 * 1000;
export const VERIFY_RESEND_COOLDOWN_MS = 60 * 1000;
export const VERIFY_MAX_SENDS_PER_HOUR = 5;
export const VERIFY_MAX_ATTEMPTS = 5;

interface PendingCode {
  email: string;
  codeHash: Buffer;
  expiresAt: number;
  attempts: number;
}

/**
 * Email verification with a 6-digit code typed into the app. Gameplay never
 * waits for it; `User.emailVerified` is there for features that should.
 * Codes are HMAC'd, compared in constant time, single use, valid 15 minutes,
 * burned after 5 wrong attempts, and bound to the address they were sent to.
 */
@Injectable()
export class EmailVerificationService {
  private readonly key = randomBytes(32);
  private readonly pending = new Map<string, PendingCode>();
  private readonly sends = new Map<string, number[]>();
  now: () => number = Date.now;

  constructor(
    private readonly users: UsersRepository,
    private readonly mail: MailService,
    private readonly notifier: UserNotifier,
  ) {}

  async sendCode(user: User): Promise<SendVerificationCodeResponse> {
    if (!user.email) throw accountError(HttpStatus.BAD_REQUEST, 'NO_EMAIL', 'Link an email address first');
    if (user.emailVerified) throw accountError(HttpStatus.CONFLICT, 'EMAIL_ALREADY_VERIFIED', 'Email is already verified');
    const now = this.now();
    const recent = (this.sends.get(user.id) ?? []).filter((t) => now - t < 60 * 60 * 1000);
    const last = recent[recent.length - 1];
    if (last !== undefined && now - last < VERIFY_RESEND_COOLDOWN_MS) {
      throw accountError(HttpStatus.TOO_MANY_REQUESTS, 'CODE_RESEND_COOLDOWN', 'Wait before requesting another code', {
        retryAt: last + VERIFY_RESEND_COOLDOWN_MS,
      });
    }
    if (recent.length >= VERIFY_MAX_SENDS_PER_HOUR) {
      throw accountError(HttpStatus.TOO_MANY_REQUESTS, 'CODE_RESEND_COOLDOWN', 'Too many codes requested, try again later', {
        retryAt: recent[0] + 60 * 60 * 1000,
      });
    }
    recent.push(now);
    this.sends.set(user.id, recent);
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const expiresAt = now + VERIFY_CODE_TTL_MS;
    this.pending.set(user.id, { email: user.email, codeHash: this.hmac(code), expiresAt, attempts: 0 });
    await this.mail.sendCode({ kind: 'EMAIL_VERIFICATION', userId: user.id, to: user.email, code, expiresAt: new Date(expiresAt) });
    return { sent: true, resendAvailableAt: now + VERIFY_RESEND_COOLDOWN_MS, expiresAt };
  }

  verify(user: User, code: string): User {
    if (user.emailVerified) throw accountError(HttpStatus.CONFLICT, 'EMAIL_ALREADY_VERIFIED', 'Email is already verified');
    const rec = this.pending.get(user.id);
    const match = timingSafeEqual(this.hmac(code), rec?.codeHash ?? this.hmac(`none:${randomInt(1_000_000)}`));
    if (!rec) throw invalid();
    rec.attempts++;
    if (rec.expiresAt <= this.now() || rec.attempts > VERIFY_MAX_ATTEMPTS || rec.email !== user.email) {
      this.pending.delete(user.id);
      throw invalid();
    }
    if (!match) {
      if (rec.attempts >= VERIFY_MAX_ATTEMPTS) this.pending.delete(user.id);
      throw invalid();
    }
    this.pending.delete(user.id);
    const updated = this.users.markEmailVerified(user.id, rec.email);
    if (!updated) throw invalid();
    this.notifier.emit<EmailVerifiedEventPayload>(user.id, AccountServerEvents.EmailVerified, { email: rec.email, verifiedAt: this.now() });
    return updated;
  }

  private hmac(code: string): Buffer {
    return createHmac('sha256', this.key).update(code).digest();
  }
}

function invalid() {
  return accountError(HttpStatus.BAD_REQUEST, 'INVALID_VERIFICATION_CODE', 'Invalid or expired code');
}
