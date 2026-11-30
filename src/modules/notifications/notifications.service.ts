import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Subscription } from 'rxjs';
import {
  AccountServerEvents,
  NOTIFICATION_CATEGORIES,
  type NotificationCategory,
  type NotificationNewEventPayload,
  type NotificationPreferences,
  type NotificationsResponse,
  type NotificationView,
  type RegisterDeviceRequest,
  type UpdateNotificationPreferencesRequest,
} from '../../contracts/accounts.contracts.js';
import { NotificationBus, type NotifyInput } from '../realtime/notification-bus.js';
import { UserNotifier } from '../realtime/user-notifier.service.js';
import { DAILY_COOLDOWN_MS } from '../rewards/rewards.module.js';
import { UsersRepository } from '../users/users.repository.js';
import type { PushSender } from './fcm.js';

export const PUSH_SENDER = Symbol('PUSH_SENDER');
export const INBOX_LIMIT = 200;
export const MAX_DEVICES_PER_USER = 10;
/** Categories pushed even while the app is open (time-critical). */
export const ALWAYS_PUSH: readonly NotificationCategory[] = ['TOURNAMENTS'];
const REMINDER_INTERVAL_MS = 10 * 60 * 1000;
const REMINDER_AFTER_MS = 60 * 60 * 1000;

interface Device {
  token: string;
  userId: string;
  platform: 'android' | 'ios';
  appVersion: string;
  updatedAt: number;
}

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  categories: Object.fromEntries(NOTIFICATION_CATEGORIES.map((c) => [c, true])) as Record<NotificationCategory, boolean>,
  quietHours: { enabled: false, startMinute: 22 * 60, endMinute: 8 * 60, tzOffsetMinutes: 0 },
};

/** Whether `now` falls in the quiet window (local time = UTC + offset; windows may wrap midnight). */
export function inQuietHours(q: NotificationPreferences['quietHours'], now: number): boolean {
  if (!q.enabled || q.startMinute === q.endMinute) return false;
  const utcMinute = Math.floor(now / 60_000) % 1440;
  const local = (((utcMinute + q.tzOffsetMinutes) % 1440) + 1440) % 1440;
  return q.startMinute < q.endMinute ? local >= q.startMinute && local < q.endMinute : local >= q.startMinute || local < q.endMinute;
}

/**
 * The single entry point for notifying a player (`notify()`, or
 * `NotificationBus.notify()` from modules that can't import this one):
 * 1. stores it in the in-app inbox (unless `inbox: false`),
 * 2. pushes `notification:new` to the player's open sockets,
 * 3. sends an FCM push when they have no open socket (or the category is
 *    time-critical), the category is enabled, and it isn't quiet hours.
 *    SYSTEM is always enabled and ignores quiet hours.
 * Also runs the daily-reward reminder sweep every 10 minutes.
 */
@Injectable()
export class NotificationsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(NotificationsService.name);
  private readonly inbox = new Map<string, NotificationView[]>();
  private readonly devices = new Map<string, Device>();
  private readonly prefs = new Map<string, NotificationPreferences>();
  private readonly reminded = new Map<string, number>();
  private readonly subs: Subscription[] = [];
  private timer: NodeJS.Timeout | null = null;
  now: () => number = Date.now;

  constructor(
    private readonly users: UsersRepository,
    private readonly notifier: UserNotifier,
    private readonly bus: NotificationBus,
    @Inject(PUSH_SENDER) private readonly push: PushSender,
  ) {}

  onModuleInit(): void {
    this.subs.push(
      this.bus.requests.subscribe(({ userId, input }) => void this.notify(userId, input)),
      this.users.deletions.subscribe((id) => this.forgetUser(id)),
    );
    this.timer = setInterval(() => void this.runDailyRewardReminders(), REMINDER_INTERVAL_MS);
    this.timer.unref();
    this.log.log(`Push delivery: ${this.push.name}`);
  }

  onModuleDestroy(): void {
    for (const s of this.subs) s.unsubscribe();
    if (this.timer) clearInterval(this.timer);
  }

  async notify(userId: string, input: NotifyInput): Promise<NotificationView | null> {
    try {
      if (!this.users.findById(userId)) return null;
      const n: NotificationView = {
        id: randomUUID(),
        type: input.type,
        category: input.category,
        title: input.title.slice(0, 120),
        body: input.body.slice(0, 400),
        data: Object.fromEntries(Object.entries(input.data ?? {}).map(([k, v]) => [k, String(v)])),
        read: false,
        createdAt: this.now(),
      };
      if (input.inbox !== false) {
        const list = this.inbox.get(userId) ?? [];
        list.unshift(n);
        if (list.length > INBOX_LIMIT) list.length = INBOX_LIMIT;
        this.inbox.set(userId, list);
      }
      const online = this.notifier.isOnline(userId);
      const unreadCount = this.unreadCount(userId);
      if (online && input.inbox !== false) {
        this.notifier.emit<NotificationNewEventPayload>(userId, AccountServerEvents.NotificationNew, { notification: n, unreadCount });
      }
      if (this.shouldPush(userId, n.category, online, input.pushOnlyWhenOffline)) await this.pushToDevices(userId, n, unreadCount);
      return n;
    } catch (e) {
      this.log.error(`notify failed: ${(e as Error).message}`);
      return null;
    }
  }

  // ------------------------------------------------------------- inbox --

  list(userId: string, cursor: string | undefined, limit: number): NotificationsResponse {
    const all = this.inbox.get(userId) ?? [];
    let start = 0;
    if (cursor) {
      const i = all.findIndex((n) => n.id === cursor);
      start = i === -1 ? all.length : i + 1;
    }
    const items = all.slice(start, start + limit).map((n) => ({ ...n, data: { ...n.data } }));
    return { items, nextCursor: start + limit < all.length ? items[items.length - 1].id : null, unreadCount: this.unreadCount(userId) };
  }

  markRead(userId: string, ids: string[] | undefined, all: boolean | undefined): { unreadCount: number } {
    const wanted = new Set(ids ?? []);
    for (const n of this.inbox.get(userId) ?? []) if (all || wanted.has(n.id)) n.read = true;
    return { unreadCount: this.unreadCount(userId) };
  }

  unreadCount(userId: string): number {
    return (this.inbox.get(userId) ?? []).filter((n) => !n.read).length;
  }

  // ----------------------------------------------------------- devices --

  /** Idempotent; a token moves to whoever registers it last (shared / resold phones). */
  registerDevice(userId: string, input: RegisterDeviceRequest): { token: string; platform: string } {
    const now = this.now();
    this.devices.set(input.token, { token: input.token, userId, platform: input.platform, appVersion: input.appVersion, updatedAt: now });
    const mine = this.devicesOf(userId).sort((a, b) => b.updatedAt - a.updatedAt);
    for (const old of mine.slice(MAX_DEVICES_PER_USER)) this.devices.delete(old.token);
    return { token: input.token, platform: input.platform };
  }

  removeDevice(userId: string, token: string): void {
    if (this.devices.get(token)?.userId === userId) this.devices.delete(token);
  }

  devicesOf(userId: string): Device[] {
    return [...this.devices.values()].filter((d) => d.userId === userId);
  }

  // ------------------------------------------------------- preferences --

  preferences(userId: string): NotificationPreferences {
    const p = this.prefs.get(userId) ?? DEFAULT_NOTIFICATION_PREFERENCES;
    return { categories: { ...p.categories }, quietHours: { ...p.quietHours } };
  }

  updatePreferences(userId: string, patch: UpdateNotificationPreferencesRequest): NotificationPreferences {
    const cur = this.preferences(userId);
    const next: NotificationPreferences = {
      categories: { ...cur.categories, ...stripUndefined(patch.categories ?? {}), SYSTEM: true },
      quietHours: { ...cur.quietHours, ...stripUndefined(patch.quietHours ?? {}) },
    };
    this.prefs.set(userId, next);
    return this.preferences(userId);
  }

  // --------------------------------------------------------- reminders --

  /** Daily reward claimable for an hour or more, player offline: one reminder per UTC day. */
  async runDailyRewardReminders(now = this.now()): Promise<number> {
    const day = Math.floor(now / DAILY_COOLDOWN_MS);
    let sent = 0;
    for (const u of this.users.activeUsers()) {
      const availableSince = u.lastDailyClaimAt ? u.lastDailyClaimAt.getTime() + DAILY_COOLDOWN_MS : u.createdAt.getTime();
      if (now - availableSince < REMINDER_AFTER_MS || this.reminded.get(u.id) === day || this.notifier.isOnline(u.id)) continue;
      this.reminded.set(u.id, day);
      await this.notify(u.id, {
        type: 'DAILY_REWARD_READY',
        category: 'REWARDS',
        title: 'Your daily chips are waiting',
        body: 'Claim your free daily reward and keep your streak going.',
        data: { screen: 'rewards' },
      });
      sent++;
    }
    return sent;
  }

  // ----------------------------------------------------------- internals --

  /** Offline -> push; online -> only time-critical categories (or a sender that asked for it). */
  private shouldPush(userId: string, category: NotificationCategory, online: boolean, onlyWhenOffline: boolean | undefined): boolean {
    if (online && (onlyWhenOffline ?? !ALWAYS_PUSH.includes(category))) return false;
    if (category === 'SYSTEM') return true;
    const p = this.preferences(userId);
    return p.categories[category] && !inQuietHours(p.quietHours, this.now());
  }

  private async pushToDevices(userId: string, n: NotificationView, badge: number): Promise<void> {
    for (const d of this.devicesOf(userId)) {
      const result = await this.push.send({ token: d.token, platform: d.platform }, n, badge);
      if (result === 'UNREGISTERED') this.devices.delete(d.token);
    }
  }

  private forgetUser(userId: string): void {
    this.inbox.delete(userId);
    this.prefs.delete(userId);
    this.reminded.delete(userId);
    for (const d of this.devicesOf(userId)) this.devices.delete(d.token);
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
