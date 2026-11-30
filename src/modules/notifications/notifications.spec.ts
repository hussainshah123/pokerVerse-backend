import { createVerify, generateKeyPairSync } from 'node:crypto';
import { Subject } from 'rxjs';
import type { NotificationView } from '../../contracts/accounts.contracts.js';
import { NotificationBus } from '../realtime/notification-bus.js';
import type { UserNotifier } from '../realtime/user-notifier.service.js';
import { UsersRepository } from '../users/users.repository.js';
import {
  buildFcmMessage,
  createPushSender,
  FCM_SCOPE,
  FcmPushSender,
  GoogleAccessTokenProvider,
  LogPushSender,
  serviceAccountAssertion,
  type PushSender,
} from './fcm.js';
import { inQuietHours, NotificationsService } from './notifications.service.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const sa = {
  project_id: 'zynga-app',
  client_email: 'fcm@zynga-app.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  token_uri: 'https://oauth2.test/token',
};
const sample: NotificationView = {
  id: 'n1',
  type: 'FRIEND_REQUEST',
  category: 'FRIENDS',
  title: 'New friend request',
  body: 'ana wants to be your friend',
  data: { userId: 'u2' },
  read: false,
  createdAt: 0,
};

describe('FCM', () => {
  it('builds an HTTP v1 message with Android channel and APNs payload', () => {
    const msg = buildFcmMessage({ token: 'tok', platform: 'ios' }, sample, 3).message;
    expect(msg.token).toBe('tok');
    expect(msg.notification).toEqual({ title: 'New friend request', body: 'ana wants to be your friend' });
    expect(msg.data).toEqual({ userId: 'u2', notificationId: 'n1', type: 'FRIEND_REQUEST', category: 'FRIENDS' });
    expect(msg.android.notification.channel_id).toBe('social');
    expect(msg.apns.payload.aps).toMatchObject({ sound: 'default', badge: 3 });
    expect(buildFcmMessage({ token: 't', platform: 'android' }, { ...sample, category: 'TOURNAMENTS' }, 0).message.android.notification.channel_id).toBe('game');
    expect(buildFcmMessage({ token: 't', platform: 'android' }, { ...sample, category: 'NEWS' }, 0).message.android.notification.channel_id).toBe('default');
  });

  it('signs a JWT-bearer assertion and caches the exchanged token', async () => {
    const assertion = serviceAccountAssertion(sa, 1_000);
    const [h, p, sig] = assertion.split('.');
    expect(JSON.parse(Buffer.from(p, 'base64url').toString())).toEqual({ iss: sa.client_email, scope: FCM_SCOPE, aud: sa.token_uri, iat: 1_000, exp: 4_600 });
    expect(createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(sig, 'base64url'))).toBe(true);

    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const form = new URLSearchParams(init?.body as string);
      expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
      expect(form.get('assertion')?.split('.')).toHaveLength(3);
      return new Response(JSON.stringify({ access_token: 'ya29.token', expires_in: 3600 }), { status: 200 });
    });
    let now = 1_000_000;
    const provider = new GoogleAccessTokenProvider(sa, fetchFn as unknown as typeof fetch, () => now);
    expect(await Promise.all([provider.token(), provider.token()])).toEqual(['ya29.token', 'ya29.token']);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    now += 3_600_000;
    await provider.token();
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('sends with the bearer token and reports unregistered tokens', async () => {
    const tokens = { token: async () => 'ya29.x', reset: vi.fn() } as unknown as GoogleAccessTokenProvider;
    const calls: { url: string; auth: string; body: { message: { token: string } } }[] = [];
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string) as { message: { token: string } };
      calls.push({ url: url as string, auth: (init!.headers as Record<string, string>).authorization, body });
      if (body.message.token === 'gone') {
        return new Response(JSON.stringify({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }), { status: 404 });
      }
      return new Response('{}', { status: body.message.token === 'boom' ? 500 : 200 });
    });
    const sender = new FcmPushSender('zynga-app', tokens, fetchFn as unknown as typeof fetch);
    expect(await sender.send({ token: 'ok', platform: 'android' }, sample, 1)).toBe('OK');
    expect(calls[0]).toMatchObject({ url: 'https://fcm.googleapis.com/v1/projects/zynga-app/messages:send', auth: 'Bearer ya29.x' });
    expect(await sender.send({ token: 'gone', platform: 'ios' }, sample, 1)).toBe('UNREGISTERED');
    expect(await sender.send({ token: 'boom', platform: 'ios' }, sample, 1)).toBe('FAILED');
  });

  it('falls back to a log-only sender without credentials; reads JSON or base64 credentials', () => {
    expect(createPushSender({})).toBeInstanceOf(LogPushSender);
    expect(createPushSender({ FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify(sa) })).toBeInstanceOf(FcmPushSender);
    expect(createPushSender({ FIREBASE_SERVICE_ACCOUNT_JSON: Buffer.from(JSON.stringify(sa)).toString('base64') })).toBeInstanceOf(FcmPushSender);
  });
});

describe('quiet hours', () => {
  const at = (h: number, m = 0) => Date.UTC(2026, 10, 30, h, m);
  it('handles same-day and overnight windows and time zones', () => {
    const night = { enabled: true, startMinute: 22 * 60, endMinute: 7 * 60, tzOffsetMinutes: 0 };
    expect(inQuietHours(night, at(23))).toBe(true);
    expect(inQuietHours(night, at(3))).toBe(true);
    expect(inQuietHours(night, at(7))).toBe(false);
    expect(inQuietHours(night, at(12))).toBe(false);
    expect(inQuietHours({ ...night, tzOffsetMinutes: 120 }, at(21))).toBe(true); // 23:00 local
    expect(inQuietHours({ ...night, enabled: false }, at(23))).toBe(false);
    expect(inQuietHours({ enabled: true, startMinute: 9 * 60, endMinute: 17 * 60, tzOffsetMinutes: -300 }, at(15))).toBe(true); // 10:00 local
  });
});

describe('NotificationsService', () => {
  function setup() {
    const users = new UsersRepository();
    const online = new Set<string>();
    const emit = vi.fn();
    const notifier = { emit, isOnline: (id: string) => online.has(id), presence: new Subject() } as unknown as UserNotifier;
    const bus = new NotificationBus();
    const results = new Map<string, 'OK' | 'UNREGISTERED'>();
    const sent: { token: string; type: string; badge: number }[] = [];
    const push: PushSender = {
      name: 'fake',
      send: async (d, n, badge) => {
        sent.push({ token: d.token, type: n.type, badge });
        return results.get(d.token) ?? 'OK';
      },
    };
    const svc = new NotificationsService(users, notifier, bus, push);
    svc.onModuleInit();
    const u = users.create({ email: null, username: 'player', passwordHash: null, isGuest: true });
    svc.registerDevice(u.id, { token: 'device-token-aaaaaaaaaaaa', platform: 'android', appVersion: '1.0.0' });
    return { users, online, emit, bus, svc, sent, results, u };
  }
  const input = { type: 'FRIEND_REQUEST', category: 'FRIENDS' as const, title: 't', body: 'b' };

  it('stores, pushes realtime when online, and FCM when offline', async () => {
    const { svc, online, emit, sent, u } = setup();
    online.add(u.id);
    await svc.notify(u.id, input);
    expect(emit).toHaveBeenCalledWith(u.id, 'notification:new', expect.objectContaining({ unreadCount: 1 }));
    expect(sent).toHaveLength(0);
    online.delete(u.id);
    await svc.notify(u.id, input);
    expect(sent).toEqual([{ token: 'device-token-aaaaaaaaaaaa', type: 'FRIEND_REQUEST', badge: 2 }]);
    await svc.notify(u.id, { ...input, type: 'TOURNAMENT_STARTING', category: 'TOURNAMENTS' });
    online.add(u.id);
    await svc.notify(u.id, { ...input, type: 'TOURNAMENT_STARTING', category: 'TOURNAMENTS' });
    expect(sent.filter((x) => x.type === 'TOURNAMENT_STARTING')).toHaveLength(2); // always-push category

    const page = svc.list(u.id, undefined, 2);
    expect(page.items).toHaveLength(2);
    expect(page.unreadCount).toBe(4);
    expect(svc.list(u.id, page.nextCursor!, 10).items).toHaveLength(2);
    expect(svc.markRead(u.id, [page.items[0].id], false).unreadCount).toBe(3);
    expect(svc.markRead(u.id, undefined, true).unreadCount).toBe(0);
  });

  it('respects categories, quiet hours and SYSTEM; DMs skip the inbox', async () => {
    const { svc, sent, u } = setup();
    svc.updatePreferences(u.id, { categories: { FRIENDS: false, SYSTEM: false } });
    expect(svc.preferences(u.id).categories.SYSTEM).toBe(true);
    await svc.notify(u.id, input);
    expect(sent).toHaveLength(0);
    expect(svc.unreadCount(u.id)).toBe(1); // still in the inbox
    svc.now = () => Date.UTC(2026, 0, 1, 23);
    svc.updatePreferences(u.id, { quietHours: { enabled: true, startMinute: 22 * 60, endMinute: 7 * 60 } });
    await svc.notify(u.id, { ...input, category: 'CLUBS' });
    expect(sent).toHaveLength(0);
    await svc.notify(u.id, { ...input, category: 'SYSTEM' });
    expect(sent).toHaveLength(1);
    await svc.notify(u.id, { ...input, type: 'DM_RECEIVED', category: 'MESSAGES', inbox: false });
    expect(svc.list(u.id, undefined, 50).items.some((n) => n.type === 'DM_RECEIVED')).toBe(false);
  });

  it('consumes the bus, drops unregistered tokens, dedupes devices and cleans up on deletion', async () => {
    const { svc, bus, results, sent, users, u } = setup();
    svc.registerDevice(u.id, { token: 'device-token-aaaaaaaaaaaa', platform: 'android', appVersion: '1.0.1' });
    expect(svc.devicesOf(u.id)).toHaveLength(1);
    results.set('device-token-aaaaaaaaaaaa', 'UNREGISTERED');
    bus.notify(u.id, input);
    await new Promise((r) => setImmediate(r));
    expect(sent).toHaveLength(1);
    expect(svc.devicesOf(u.id)).toHaveLength(0);
    users.anonymize(u.id);
    expect(svc.unreadCount(u.id)).toBe(0);
  });

  it('sends one daily-reward reminder per day to offline players with a claim waiting 1h+', async () => {
    const { svc, users, online, u } = setup();
    const now = u.createdAt.getTime() + 2 * 3600_000;
    const fresh = users.create({ email: null, username: 'fresh', passwordHash: null, isGuest: true });
    users.update(fresh.id, { lastDailyClaimAt: new Date(now - 1000) });
    const onlineUser = users.create({ email: null, username: 'online', passwordHash: null, isGuest: true });
    online.add(onlineUser.id);
    expect(await svc.runDailyRewardReminders(now)).toBe(1);
    expect(await svc.runDailyRewardReminders(now + 60_000)).toBe(0);
    expect(svc.list(u.id, undefined, 5).items[0].type).toBe('DAILY_REWARD_READY');
  });
});
