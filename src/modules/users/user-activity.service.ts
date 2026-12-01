import { Injectable } from '@nestjs/common';
import type { LoginMethod, PlayerSourceView, SignupMethod, SignupPlatform } from '../../contracts/admin.contracts.js';
import type { User } from './users.repository.js';

export const ACTIVITY_DAYS_KEPT = 90;
export const SEEN_THROTTLE_MS = 60_000;
const DAY_MS = 86_400_000;

/** What the app says about itself (`x-platform`, `x-app-version`), sanitized. */
export interface ClientSource {
  platform: SignupPlatform;
  appVersion: string | null;
}

export const UNKNOWN_SOURCE: ClientSource = { platform: 'UNKNOWN', appVersion: null };

const VERSION = /^\d{1,5}(\.\d{1,5}){0,3}([-+][0-9A-Za-z.-]{1,32})?$/;

function header(headers: Record<string, unknown> | undefined, name: string): string | null {
  const raw = headers?.[name];
  const v = Array.isArray(raw) ? raw[0] : raw;
  return typeof v === 'string' ? v.trim() : null;
}

/** Reads and sanitizes `x-platform` (android|ios|web) and `x-app-version` (semver-ish, ≤ 40 chars). */
export function clientSource(headers: Record<string, unknown> | undefined): ClientSource {
  const p = header(headers, 'x-platform')?.toLowerCase().slice(0, 16);
  const platform: SignupPlatform = p === 'android' ? 'ANDROID' : p === 'ios' ? 'IOS' : p === 'web' ? 'WEB' : 'UNKNOWN';
  const v = header(headers, 'x-app-version');
  const appVersion = v && v.length <= 40 && VERSION.test(v) ? v : null;
  return { platform, appVersion };
}

/** UTC day key `YYYY-MM-DD`. */
export function dayKey(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

interface ActivityRecord {
  signupPlatform: SignupPlatform;
  signupMethod: SignupMethod;
  signupAppVersion: string | null;
  linkedMethods: { method: SignupMethod; at: number }[];
  lastLoginAt: number | null;
  lastLoginPlatform: SignupPlatform | null;
  lastLoginMethod: LoginMethod | null;
  lastLoginAppVersion: string | null;
  lastSeenAt: number | null;
  /** UTC days with activity, last 90 days. */
  days: Set<string>;
}

/**
 * Signup/login source and activity per account (admin dashboard, retention).
 * Holds no personal data: platform, method, app version and day keys only.
 * In memory; target table `user_activity` + `user_activity_days`.
 */
@Injectable()
export class UserActivityService {
  private readonly records = new Map<string, ActivityRecord>();
  /** Sign-ins + refreshes per UTC day (engagement "sessions"). */
  private readonly sessionsPerDay = new Map<string, number>();
  now: () => number = Date.now;

  /** A new account. `signupMethod` never changes afterwards. */
  recordSignup(userId: string, method: SignupMethod, src: ClientSource = UNKNOWN_SOURCE, at = this.now()): void {
    const rec = this.ensure(userId, method);
    rec.signupMethod = method;
    rec.signupPlatform = src.platform;
    rec.signupAppVersion = src.appVersion;
    this.recordLogin(userId, method, src, at);
  }

  /** Sign-in or token refresh: last-login fields, a session and an active day. */
  recordLogin(userId: string, method: LoginMethod, src: ClientSource = UNKNOWN_SOURCE, at = this.now()): void {
    const rec = this.ensure(userId);
    rec.lastLoginAt = at;
    if (method !== 'REFRESH' || rec.lastLoginMethod === null) rec.lastLoginMethod = method;
    if (src.platform !== 'UNKNOWN' || rec.lastLoginPlatform === null) rec.lastLoginPlatform = src.platform;
    if (src.appVersion) rec.lastLoginAppVersion = src.appVersion;
    const day = dayKey(at);
    this.sessionsPerDay.set(day, (this.sessionsPerDay.get(day) ?? 0) + 1);
    if (this.sessionsPerDay.size > ACTIVITY_DAYS_KEPT + 5) this.sessionsPerDay.delete(this.sessionsPerDay.keys().next().value!);
    this.markSeen(rec, at);
  }

  /** Guest later linked email / Google / Apple: history only, signupMethod stays. */
  recordLink(userId: string, method: SignupMethod, at = this.now()): void {
    const rec = this.ensure(userId);
    if (rec.signupMethod === method || rec.linkedMethods.some((l) => l.method === method)) return;
    rec.linkedMethods.push({ method, at });
  }

  /** Authenticated request: lastSeenAt at most once a minute, plus the active day. */
  touch(userId: string, at = this.now()): void {
    const rec = this.ensure(userId);
    if (rec.lastSeenAt !== null && at - rec.lastSeenAt < SEEN_THROTTLE_MS && at >= rec.lastSeenAt) return;
    this.markSeen(rec, at);
  }

  view(user: Pick<User, 'id' | 'isGuest'>, at = this.now()): PlayerSourceView {
    const rec = this.records.get(user.id);
    const cutoff = dayKey(at - (ACTIVITY_DAYS_KEPT - 1) * DAY_MS);
    return {
      signupPlatform: rec?.signupPlatform ?? 'UNKNOWN',
      signupMethod: rec?.signupMethod ?? (user.isGuest ? 'GUEST' : 'EMAIL'),
      signupAppVersion: rec?.signupAppVersion ?? null,
      linkedMethods: rec ? rec.linkedMethods.map((l) => ({ ...l })) : [],
      lastLoginAt: rec?.lastLoginAt ?? null,
      lastLoginPlatform: rec?.lastLoginPlatform ?? null,
      lastLoginMethod: rec?.lastLoginMethod ?? null,
      lastLoginAppVersion: rec?.lastLoginAppVersion ?? null,
      lastSeenAt: rec?.lastSeenAt ?? null,
      activeDays90: rec ? [...rec.days].filter((d) => d >= cutoff).length : 0,
    };
  }

  /** Active UTC days of one account (read-only view). */
  daysOf(userId: string): ReadonlySet<string> {
    return this.records.get(userId)?.days ?? new Set<string>();
  }

  sessionsOn(day: string): number {
    return this.sessionsPerDay.get(day) ?? 0;
  }

  /** Accounts active on that UTC day. */
  activeOn(day: string): number {
    let n = 0;
    for (const r of this.records.values()) if (r.days.has(day)) n++;
    return n;
  }

  /** Accounts active on any of the given days. */
  activeInAny(days: string[]): number {
    let n = 0;
    for (const r of this.records.values()) if (days.some((d) => r.days.has(d))) n++;
    return n;
  }

  private ensure(userId: string, method?: SignupMethod): ActivityRecord {
    let rec = this.records.get(userId);
    if (!rec) {
      rec = {
        signupPlatform: 'UNKNOWN',
        signupMethod: method ?? 'GUEST',
        signupAppVersion: null,
        linkedMethods: [],
        lastLoginAt: null,
        lastLoginPlatform: null,
        lastLoginMethod: null,
        lastLoginAppVersion: null,
        lastSeenAt: null,
        days: new Set(),
      };
      this.records.set(userId, rec);
    }
    return rec;
  }

  private markSeen(rec: ActivityRecord, at: number): void {
    rec.lastSeenAt = Math.max(rec.lastSeenAt ?? 0, at);
    const day = dayKey(at);
    if (rec.days.has(day)) return;
    rec.days.add(day);
    if (rec.days.size > ACTIVITY_DAYS_KEPT) {
      const cutoff = dayKey(at - (ACTIVITY_DAYS_KEPT - 1) * DAY_MS);
      for (const d of rec.days) if (d < cutoff) rec.days.delete(d);
    }
  }
}
