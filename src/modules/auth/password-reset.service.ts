import { BadRequestException, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { PasswordHasher, TokenService } from '@nestjs/authentication';
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { UsersRepository } from '../users/users.repository.js';
import { MailService } from './mail.service.js';

export const RESET_CODE_TTL_MS = 15 * 60 * 1000;
export const RESET_MAX_ATTEMPTS = 5;
/** Codes per address per TTL window, whether or not the address has an account. */
export const RESET_MAX_REQUESTS = 3;

interface ResetRecord {
  userId: string;
  email: string;
  codeHash: Buffer;
  /** Hash of the password hash when the code was sent: any password change voids the code. */
  fingerprint: string;
  expiresAt: number;
  attempts: number;
}

/**
 * "Forgot password" with a 6-digit code typed into the app (spec §17.1).
 *
 * `@nestjs/authentication`'s `PasswordResetService` sends 256-bit *link*
 * tokens to a web page; the mobile flow here needs a short code, so this
 * follows the same rules by hand:
 * - `request()` answers before looking anything up (no enumeration by
 *   answer or timing); the code goes to the address stored on the account.
 * - Codes are stored as HMACs, compared with `timingSafeEqual`, single use,
 *   valid 15 minutes, 5 wrong attempts burn them, a new code replaces the
 *   previous one, and at most 3 are sent per address per 15 minutes.
 * - A reset stores the new hash and signs out every device.
 */
@Injectable()
export class PasswordResetCodesService implements OnModuleDestroy {
  private readonly log = new Logger(PasswordResetCodesService.name);
  private readonly key = randomBytes(32);
  private readonly codes = new Map<string, ResetRecord>();
  private readonly requests = new Map<string, number[]>();
  private readonly inFlight = new Set<Promise<void>>();
  now: () => number = Date.now;

  constructor(
    private readonly users: UsersRepository,
    private readonly hasher: PasswordHasher,
    private readonly tokens: TokenService,
    private readonly mail: MailService,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await this.settled();
  }

  /** Returns at once; the lookup and the email happen afterwards. */
  request(email: string): void {
    const key = normalize(email);
    const p = new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => this.issue(key))
      .catch((e: unknown) => this.log.error(`Password reset request failed: ${(e as Error).message}`))
      .finally(() => this.inFlight.delete(p));
    this.inFlight.add(p);
  }

  /** Waits for queued requests (tests, shutdown). */
  async settled(): Promise<void> {
    await Promise.all(this.inFlight);
  }

  async reset(email: string, code: string, newPassword: string): Promise<void> {
    const key = normalize(email);
    const rec = this.codes.get(key);
    const given = this.hmac(code);
    // Compare against something even when there is no record, so both paths cost the same.
    const match = timingSafeEqual(given, rec?.codeHash ?? this.hmac(`none:${randomInt(1_000_000)}`));
    if (!rec) throw invalid();
    rec.attempts++;
    if (rec.expiresAt <= this.now() || rec.attempts > RESET_MAX_ATTEMPTS) {
      this.codes.delete(key);
      throw invalid();
    }
    if (!match) {
      if (rec.attempts >= RESET_MAX_ATTEMPTS) this.codes.delete(key);
      throw invalid();
    }
    this.codes.delete(key); // single use, before the first await
    const user = this.users.findById(rec.userId);
    if (!user || user.email !== rec.email || fingerprint(this.users.passwordHashOf(user.id)) !== rec.fingerprint) throw invalid();
    const hash = await this.hasher.hash(newPassword);
    this.users.updatePasswordHash(user.id, hash);
    await this.tokens.revokeAll(user.id);
  }

  private async issue(email: string): Promise<void> {
    const now = this.now();
    const recent = (this.requests.get(email) ?? []).filter((t) => now - t < RESET_CODE_TTL_MS);
    if (recent.length >= RESET_MAX_REQUESTS) return;
    recent.push(now);
    this.requests.set(email, recent);
    this.sweep(now);

    const user = this.users.findByEmail(email);
    if (!user?.email) return;
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const expiresAt = now + RESET_CODE_TTL_MS;
    this.codes.set(email, {
      userId: user.id,
      email: user.email,
      codeHash: this.hmac(code),
      fingerprint: fingerprint(this.users.passwordHashOf(user.id)),
      expiresAt,
      attempts: 0,
    });
    await this.mail.sendCode({ kind: 'PASSWORD_RESET', userId: user.id, to: user.email, code, expiresAt: new Date(expiresAt) });
  }

  private hmac(code: string): Buffer {
    return createHmac('sha256', this.key).update(code).digest();
  }

  private sweep(now: number): void {
    if (this.requests.size < 1_000) return;
    for (const [k, times] of this.requests) if (times.every((t) => now - t >= RESET_CODE_TTL_MS)) this.requests.delete(k);
    for (const [k, r] of this.codes) if (r.expiresAt <= now) this.codes.delete(k);
  }
}

function normalize(email: string): string {
  return email.trim().toLowerCase().normalize('NFC');
}

function fingerprint(hash: string | null): string {
  return createHash('sha256').update(hash ?? '').digest('hex');
}

function invalid(): BadRequestException {
  return new BadRequestException({ statusCode: 400, error: 'Bad Request', message: 'Invalid or expired code', code: 'INVALID_RESET_CODE' });
}
