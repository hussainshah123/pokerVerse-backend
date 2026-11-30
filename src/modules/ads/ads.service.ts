import { Injectable, Logger } from '@nestjs/common';
import { createPublicKey, verify } from 'node:crypto';
import { UsersRepository } from '../users/users.repository.js';
import { WalletService } from '../wallet/wallet.service.js';

export const ADMOB_KEYS_URL = 'https://www.gstatic.com/admob/reward/verifier-keys.json';
const KEY_CACHE_MS = 24 * 60 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;

export interface AdMobKey {
  keyId: number | string;
  pem: string;
}

/** Fetches Google's published verifier keys. Swappable for tests. */
export type KeyFetcher = () => Promise<AdMobKey[]>;

export const fetchAdMobKeys: KeyFetcher = async () => {
  const res = await fetch(ADMOB_KEYS_URL, { signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`AdMob keys HTTP ${res.status}`);
  const body = (await res.json()) as { keys: AdMobKey[] };
  return body.keys;
};

export type SsvResult =
  | { ok: true; credited: boolean; reason?: 'DUPLICATE' | 'DAILY_CAP' | 'DISABLED' | 'UNKNOWN_USER'; transactionId: string }
  | { ok: false; error: 'BAD_SIGNATURE' | 'MALFORMED' | 'UNKNOWN_KEY' };

/**
 * Rewarded-ads server-side verification (AdMob SSV). Google calls our
 * callback with query params ending in `&signature=..&key_id=..`; the
 * signature is ECDSA P-256 / SHA-256 (DER, base64url) over everything before
 * `&signature=`. Valid callbacks credit ADS_REWARD_CHIPS once per
 * `ad:<transaction_id>`, at most ADS_DAILY_CAP per user per UTC day.
 */
@Injectable()
export class AdsService {
  private readonly log = new Logger(AdsService.name);
  private keys: { at: number; keys: Map<string, string> } | null = null;
  private readonly perDay = new Map<string, number>();
  fetchKeys: KeyFetcher = fetchAdMobKeys;
  clock: () => number = () => Date.now();

  constructor(
    private readonly wallet: WalletService,
    private readonly users: UsersRepository,
  ) {}

  get enabled(): boolean {
    return process.env.ADMOB_ENABLED === 'true';
  }

  get rewardChips(): number {
    return Math.max(1, Math.floor(Number(process.env.ADS_REWARD_CHIPS) || 500));
  }

  get dailyCap(): number {
    return Math.max(0, Math.floor(Number(process.env.ADS_DAILY_CAP) || 5));
  }

  private async key(keyId: string): Promise<string | undefined> {
    const now = this.clock();
    if (!this.keys || now - this.keys.at > KEY_CACHE_MS || !this.keys.keys.has(keyId)) {
      const list = await this.fetchKeys();
      this.keys = { at: now, keys: new Map(list.map((k) => [String(k.keyId), k.pem])) };
    }
    return this.keys.keys.get(keyId);
  }

  /** `rawQuery` is the exact query string as received (order matters for the signature). */
  async verifySignature(rawQuery: string): Promise<{ ok: true; params: URLSearchParams } | { ok: false; error: 'BAD_SIGNATURE' | 'MALFORMED' | 'UNKNOWN_KEY' }> {
    const idx = rawQuery.indexOf('&signature=');
    if (idx < 0) return { ok: false, error: 'MALFORMED' };
    const message = rawQuery.slice(0, idx);
    const params = new URLSearchParams(rawQuery);
    const signature = params.get('signature');
    const keyId = params.get('key_id');
    if (!signature || !keyId) return { ok: false, error: 'MALFORMED' };
    let pem: string | undefined;
    try {
      pem = await this.key(keyId);
    } catch (e) {
      this.log.warn(`AdMob key fetch failed: ${(e as Error).message}`);
    }
    if (!pem) return { ok: false, error: 'UNKNOWN_KEY' };
    let valid = false;
    try {
      valid = verify('sha256', Buffer.from(message), createPublicKey(pem), Buffer.from(signature, 'base64url'));
    } catch {
      valid = false;
    }
    return valid ? { ok: true, params } : { ok: false, error: 'BAD_SIGNATURE' };
  }

  private dayKey(userId: string, now: number): string {
    return `${userId}:${Math.floor(now / DAY)}`;
  }

  async handleCallback(rawQuery: string): Promise<SsvResult> {
    const v = await this.verifySignature(rawQuery);
    if (!v.ok) return v;
    const tx = v.params.get('transaction_id');
    const userId = v.params.get('user_id') || v.params.get('custom_data');
    if (!tx || !userId) return { ok: false, error: 'MALFORMED' };
    if (!this.enabled) return { ok: true, credited: false, reason: 'DISABLED', transactionId: tx };
    if (!this.users.findById(userId)) return { ok: true, credited: false, reason: 'UNKNOWN_USER', transactionId: tx };
    const key = `ad:${tx}`;
    if (this.wallet.hasKey(key)) return { ok: true, credited: false, reason: 'DUPLICATE', transactionId: tx };
    const now = this.clock();
    const dk = this.dayKey(userId, now);
    const used = this.perDay.get(dk) ?? 0;
    if (used >= this.dailyCap) return { ok: true, credited: false, reason: 'DAILY_CAP', transactionId: tx };
    this.wallet.apply({ userId, amount: this.rewardChips, type: 'AD_REWARD', reference: 'admob', idempotencyKey: key });
    this.perDay.set(dk, used + 1);
    return { ok: true, credited: true, transactionId: tx };
  }

  status(userId: string) {
    const now = this.clock();
    return {
      enabled: this.enabled,
      rewardChips: this.rewardChips,
      dailyCap: this.dailyCap,
      remainingToday: Math.max(0, this.dailyCap - (this.perDay.get(this.dayKey(userId, now)) ?? 0)),
      nextResetAt: (Math.floor(now / DAY) + 1) * DAY,
    };
  }
}
