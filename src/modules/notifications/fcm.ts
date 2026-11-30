import { Logger } from '@nestjs/common';
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AndroidChannel, NotificationCategory, NotificationView } from '../../contracts/accounts.contracts.js';

export const DEFAULT_FIREBASE_PROJECT = 'zynga-app';
export const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
export const GOOGLE_TOKEN_URI = 'https://oauth2.googleapis.com/token';

export interface PushDevice {
  token: string;
  platform: 'android' | 'ios';
}
export type PushResult = 'OK' | 'UNREGISTERED' | 'FAILED';

/** Sends one push to one device. */
export interface PushSender {
  readonly name: string;
  send(device: PushDevice, notification: NotificationView, badge: number): Promise<PushResult>;
}

export interface ServiceAccount {
  project_id?: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

const CHANNEL: Record<NotificationCategory, AndroidChannel> = {
  FRIENDS: 'social',
  MESSAGES: 'social',
  CLUBS: 'social',
  INVITES: 'game',
  TOURNAMENTS: 'game',
  REWARDS: 'game',
  PURCHASES: 'default',
  NEWS: 'default',
  SYSTEM: 'default',
};

export function androidChannelFor(category: NotificationCategory): AndroidChannel {
  return CHANNEL[category];
}

/**
 * FCM HTTP v1 `messages:send` body. iOS is delivered by FCM through APNs
 * (with the APNs key uploaded to Firebase), so one message carries both the
 * Android options and the APNs payload. `data` values are strings, as FCM
 * requires; the app routes on `type` and the ids in `data`.
 */
export function buildFcmMessage(device: PushDevice, n: NotificationView, badge: number) {
  return {
    message: {
      token: device.token,
      notification: { title: n.title, body: n.body },
      data: { ...n.data, notificationId: n.id, type: n.type, category: n.category },
      android: {
        priority: 'high',
        collapse_key: n.type,
        notification: { channel_id: androidChannelFor(n.category), sound: 'default', tag: n.type },
      },
      apns: {
        headers: { 'apns-priority': '10', 'apns-push-type': 'alert' },
        payload: { aps: { alert: { title: n.title, body: n.body }, sound: 'default', badge, 'thread-id': n.category } },
      },
    },
  };
}

function b64url(o: unknown): string {
  return Buffer.from(JSON.stringify(o)).toString('base64url');
}

/** Signed RS256 JWT assertion for the OAuth 2.0 JWT-bearer grant (RFC 7523). */
export function serviceAccountAssertion(sa: ServiceAccount, nowSec: number): string {
  const head = `${b64url({ alg: 'RS256', typ: 'JWT' })}.${b64url({
    iss: sa.client_email,
    scope: FCM_SCOPE,
    aud: sa.token_uri ?? GOOGLE_TOKEN_URI,
    iat: nowSec,
    exp: nowSec + 3600,
  })}`;
  return `${head}.${createSign('RSA-SHA256').update(head).sign(sa.private_key).toString('base64url')}`;
}

/** Access tokens for the FCM scope, cached until a minute before they expire; one exchange at a time. */
export class GoogleAccessTokenProvider {
  private cached: { token: string; expiresAt: number } | null = null;
  private inflight: Promise<string> | null = null;

  constructor(
    private readonly sa: ServiceAccount,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async token(): Promise<string> {
    if (this.cached && this.cached.expiresAt - 60_000 > this.now()) return this.cached.token;
    this.inflight ??= this.exchange().finally(() => (this.inflight = null));
    return this.inflight;
  }

  /** Forget the token (after a 401). */
  reset(): void {
    this.cached = null;
  }

  private async exchange(): Promise<string> {
    const assertion = serviceAccountAssertion(this.sa, Math.floor(this.now() / 1000));
    const res = await this.fetchFn(this.sa.token_uri ?? GOOGLE_TOKEN_URI, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Google token exchange failed: HTTP ${res.status}`);
    const body = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new Error('Google token exchange returned no access_token');
    this.cached = { token: body.access_token, expiresAt: this.now() + (body.expires_in ?? 3600) * 1000 };
    return body.access_token;
  }
}

/** FCM HTTP v1: https://fcm.googleapis.com/v1/projects/<project>/messages:send */
export class FcmPushSender implements PushSender {
  readonly name = 'fcm';
  private readonly log = new Logger('FcmPushSender');
  private readonly url: string;

  constructor(
    projectId: string,
    private readonly tokens: GoogleAccessTokenProvider,
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    this.url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`;
  }

  async send(device: PushDevice, n: NotificationView, badge: number): Promise<PushResult> {
    try {
      let res = await this.post(device, n, badge);
      if (res.status === 401) {
        this.tokens.reset();
        res = await this.post(device, n, badge);
      }
      if (res.ok) return 'OK';
      const body = (await res.json().catch(() => ({}))) as { error?: { status?: string; details?: { errorCode?: string }[] } };
      const code = body.error?.details?.find((d) => d.errorCode)?.errorCode ?? body.error?.status;
      if (res.status === 404 || code === 'UNREGISTERED') return 'UNREGISTERED';
      this.log.warn(`FCM send failed: HTTP ${res.status} ${code ?? ''}`.trim());
      return 'FAILED';
    } catch (e) {
      this.log.warn(`FCM send failed: ${(e as Error).message}`);
      return 'FAILED';
    }
  }

  private async post(device: PushDevice, n: NotificationView, badge: number): Promise<Response> {
    return this.fetchFn(this.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${await this.tokens.token()}`, 'content-type': 'application/json' },
      body: JSON.stringify(buildFcmMessage(device, n, badge)),
      signal: AbortSignal.timeout(10_000),
    });
  }
}

/** No Firebase credentials: log that a push would have gone out (no token, no text). */
export class LogPushSender implements PushSender {
  readonly name = 'log';
  private readonly log = new Logger('PushSender');
  readonly sent: { device: PushDevice; notification: NotificationView; badge: number }[] = [];

  async send(device: PushDevice, notification: NotificationView, badge: number): Promise<PushResult> {
    if (process.env.NODE_ENV === 'test') this.sent.push({ device, notification, badge });
    else this.log.log(`[push disabled] ${notification.type} to a ${device.platform} device`);
    return 'OK';
  }
}

/**
 * `FIREBASE_SERVICE_ACCOUNT_JSON` (the JSON itself, or base64 of it) or
 * `FIREBASE_SERVICE_ACCOUNT_PATH` (a file). `null` when neither is set.
 */
export function loadServiceAccount(env: Record<string, string | undefined> = process.env): ServiceAccount | null {
  let raw = env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (!raw && env.FIREBASE_SERVICE_ACCOUNT_PATH?.trim()) raw = readFileSync(env.FIREBASE_SERVICE_ACCOUNT_PATH.trim(), 'utf8');
  if (!raw) return null;
  if (!raw.startsWith('{')) raw = Buffer.from(raw, 'base64').toString('utf8');
  const sa = JSON.parse(raw) as ServiceAccount;
  if (!sa.client_email || !sa.private_key) throw new Error('Firebase service account is missing client_email or private_key');
  return sa;
}

export function createPushSender(env: Record<string, string | undefined> = process.env): PushSender {
  const sa = loadServiceAccount(env);
  if (!sa) return new LogPushSender();
  const project = env.FIREBASE_PROJECT_ID?.trim() || sa.project_id || DEFAULT_FIREBASE_PROJECT;
  return new FcmPushSender(project, new GoogleAccessTokenProvider(sa));
}
