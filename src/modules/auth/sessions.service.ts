import { Injectable, NotFoundException } from '@nestjs/common';
import { AuthenticationStorage, InMemoryRefreshTokenStore, type RefreshTokenRecord, type RefreshTokenStore } from '@nestjs/authentication';
import { randomUUID } from 'node:crypto';
import type { SessionView } from '../../contracts/accounts.contracts.js';

interface SessionRecord {
  id: string;
  userId: string;
  deviceName: string;
  method: string;
  createdAt: number;
  lastUsedAt: number;
  /** Set when the first refresh token of the sign-in is saved. */
  familyId: string | null;
  familyExpiresAt: number;
  revoked: boolean;
}

const MAX_DEVICE_NAME = 64;

/** Trims the `x-device-name` header to something safe to show back. */
export function deviceLabel(header: unknown): string {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== 'string') return 'Unknown device';
  // oxlint-disable-next-line no-control-regex -- stripping control characters is the point
  const clean = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_DEVICE_NAME);
  return clean || 'Unknown device';
}

/**
 * Device sessions = refresh-token families.
 *
 * Every sign-in gets a session id (`sid` claim, carried by every access and
 * refresh token of the family). This class is also the module's
 * `RefreshTokenStore`: it delegates to the in-memory store and watches
 * saves (last use) and revocations (sign-out, reuse detection, sign-out
 * everywhere), so the session list is always what `TokenService` enforces.
 * `JwtAuth` rejects access tokens of a revoked session at once instead of
 * letting them live until they expire.
 *
 * Replace `inner` with a database-backed `RefreshTokenStore` and persist the
 * session records when PostgreSQL is provisioned.
 */
@Injectable()
export class SessionsService implements RefreshTokenStore {
  private readonly inner: RefreshTokenStore = new InMemoryRefreshTokenStore();
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly byFamily = new Map<string, string>();
  now: () => number = Date.now;
  private saves = 0;

  constructor(storage: AuthenticationStorage) {
    storage.registerSource({ refreshTokens: this });
  }

  /** Starts a session; pass the id as the `sid` claim to `TokenService.issue()`. */
  start(userId: string, deviceName: string, method: string): string {
    const id = randomUUID();
    const now = this.now();
    this.sessions.set(id, { id, userId, deviceName, method, createdAt: now, lastUsedAt: now, familyId: null, familyExpiresAt: Infinity, revoked: false });
    return id;
  }

  /** True for a session that was signed out (unknown ids are not revoked: tokens minted before sessions existed). */
  isRevoked(sid: unknown): boolean {
    if (typeof sid !== 'string') return false;
    const s = this.sessions.get(sid);
    return !!s && (s.revoked || s.familyExpiresAt <= this.now());
  }

  list(userId: string, currentSid?: string): SessionView[] {
    return [...this.sessions.values()]
      .filter((s) => s.userId === userId && s.familyId && !this.isRevoked(s.id))
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
      .map((s) => ({
        id: s.id,
        deviceName: s.deviceName,
        method: s.method,
        createdAt: s.createdAt,
        lastUsedAt: s.lastUsedAt,
        current: s.id === currentSid,
      }));
  }

  async revokeSession(userId: string, sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s || s.userId !== userId || !s.familyId || this.isRevoked(s.id)) throw new NotFoundException('Session not found');
    s.revoked = true;
    await this.inner.revokeRefreshTokenFamily(s.familyId);
  }

  /** Marks every session of the user revoked (also called through `revokeUserRefreshTokens`). */
  revokeAllFor(userId: string): void {
    for (const s of this.sessions.values()) if (s.userId === userId) s.revoked = true;
  }

  // ---------------------------------------------------- RefreshTokenStore --

  getRefreshToken(id: string) {
    return this.inner.getRefreshToken(id);
  }

  async saveRefreshToken(record: RefreshTokenRecord): Promise<void> {
    await this.inner.saveRefreshToken(record);
    const sid = record.claims?.sid;
    const s = typeof sid === 'string' ? this.sessions.get(sid) : undefined;
    if (!s || s.userId !== record.userId) return;
    s.familyId = record.familyId;
    s.familyExpiresAt = record.familyExpiresAt.getTime();
    s.lastUsedAt = record.createdAt.getTime();
    this.byFamily.set(record.familyId, s.id);
    this.sweep();
  }

  markRefreshTokenUsed(id: string, at: Date): Promise<boolean> {
    return this.inner.markRefreshTokenUsed(id, at);
  }

  async revokeRefreshTokenFamily(familyId: string): Promise<void> {
    await this.inner.revokeRefreshTokenFamily(familyId);
    const sid = this.byFamily.get(familyId);
    const s = sid ? this.sessions.get(sid) : undefined;
    if (s) s.revoked = true;
  }

  isRefreshTokenFamilyRevoked(familyId: string): Promise<boolean> {
    return this.inner.isRefreshTokenFamilyRevoked(familyId);
  }

  async revokeUserRefreshTokens(userId: string): Promise<void> {
    await this.inner.revokeUserRefreshTokens(userId);
    this.revokeAllFor(userId);
  }

  /** Forget sessions that ended more than a day ago, so the map stays bounded. */
  private sweep(): void {
    if (++this.saves % 512 !== 0) return;
    const cutoff = this.now() - 24 * 60 * 60 * 1000;
    for (const [id, s] of this.sessions) {
      const ended = !s.familyId ? s.createdAt : s.revoked ? s.lastUsedAt : s.familyExpiresAt;
      if (ended < cutoff) {
        this.sessions.delete(id);
        if (s.familyId) this.byFamily.delete(s.familyId);
      }
    }
  }
}
