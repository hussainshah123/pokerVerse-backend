import { HttpStatus, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Subscription } from 'rxjs';
import {
  AccountServerEvents,
  type AccountExport,
  type ExportRequestView,
  type PreferencesUpdatedEventPayload,
  type UpdatePreferencesRequest,
  type UserPreferences,
} from '../../contracts/accounts.contracts.js';
import { accountError } from '../../common/account-errors.js';
import { UserNotifier } from '../realtime/user-notifier.service.js';
import { UsersRepository } from '../users/users.repository.js';

export const EXPORTS_PER_DAY = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_PREFERENCES: UserPreferences = {
  audio: { sfx: true, sfxVolume: 0.8, music: true, musicVolume: 0.5 },
  gameplay: {
    haptics: true,
    animationQuality: 'HIGH',
    fourColorDeck: false,
    confirmAllIn: true,
    autoMuck: true,
    showBigBlinds: false,
    autoRebuyDefault: false,
    autoTopUpDefault: false,
    tableTheme: null,
  },
  language: 'en',
  updatedAt: 0,
};

interface ExportFile {
  view: ExportRequestView;
  userId: string;
  data: AccountExport;
}

/** Settings synced across devices, and data-export requests. */
@Injectable()
export class SettingsService implements OnModuleInit, OnModuleDestroy {
  private readonly prefs = new Map<string, UserPreferences>();
  private readonly exports = new Map<string, ExportFile>();
  private sub?: Subscription;
  now: () => number = Date.now;

  constructor(
    private readonly users: UsersRepository,
    private readonly notifier: UserNotifier,
  ) {}

  onModuleInit(): void {
    this.sub = this.users.deletions.subscribe((id) => {
      this.prefs.delete(id);
      for (const [k, f] of this.exports) if (f.userId === id) this.exports.delete(k);
    });
  }

  onModuleDestroy(): void {
    this.sub?.unsubscribe();
  }

  preferences(userId: string): UserPreferences {
    return clone(this.prefs.get(userId) ?? DEFAULT_PREFERENCES);
  }

  /** Partial deep merge, last write wins; a client that saw an older version gets 409 with the current value. */
  updatePreferences(userId: string, patch: UpdatePreferencesRequest): UserPreferences {
    const cur = this.preferences(userId);
    if (patch.updatedAt !== undefined && patch.updatedAt < cur.updatedAt) {
      throw accountError(HttpStatus.CONFLICT, 'STALE_PREFERENCES', 'Settings changed on another device', { current: cur });
    }
    const next: UserPreferences = {
      audio: { ...cur.audio, ...defined(patch.audio) },
      gameplay: { ...cur.gameplay, ...defined(patch.gameplay) },
      language: patch.language ?? cur.language,
      updatedAt: Math.max(this.now(), cur.updatedAt + 1),
    };
    this.prefs.set(userId, next);
    this.notifier.emit<PreferencesUpdatedEventPayload>(userId, AccountServerEvents.PreferencesUpdated, { preferences: clone(next) });
    return clone(next);
  }

  /** Builds the export now (synchronous) and keeps it 24 h; 3 per day. */
  createExport(userId: string, build: () => AccountExport): ExportRequestView {
    const now = this.now();
    this.sweep(now);
    const today = [...this.exports.values()].filter((f) => f.userId === userId && now - f.view.requestedAt < DAY_MS).length;
    if (today >= EXPORTS_PER_DAY) throw accountError(HttpStatus.TOO_MANY_REQUESTS, 'EXPORT_LIMIT', `At most ${EXPORTS_PER_DAY} exports per day`);
    const requestId = randomUUID();
    const view: ExportRequestView = {
      requestId,
      status: 'READY',
      requestedAt: now,
      readyAt: now,
      expiresAt: now + DAY_MS,
      downloadPath: `/v1/profile/export-requests/${requestId}`,
    };
    this.exports.set(requestId, { view, userId, data: build() });
    return { ...view };
  }

  exportFile(userId: string, requestId: string): AccountExport {
    this.sweep(this.now());
    const f = this.exports.get(requestId);
    if (!f || f.userId !== userId) throw accountError(HttpStatus.NOT_FOUND, 'EXPORT_NOT_FOUND', 'Export not found or expired');
    return f.data;
  }

  private sweep(now: number): void {
    for (const [k, f] of this.exports) if (f.view.expiresAt <= now) this.exports.delete(k);
  }
}

function clone(p: UserPreferences): UserPreferences {
  return { ...p, audio: { ...p.audio }, gameplay: { ...p.gameplay } };
}

function defined<T extends object>(o: T | undefined): Partial<T> {
  return Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== undefined)) as Partial<T>;
}
