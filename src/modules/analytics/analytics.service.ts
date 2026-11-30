import { Injectable, type OnModuleInit } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { AnalyticsEventInput } from '../../contracts/progression.contracts.js';
import { factsFor } from '../tables/hand-facts.js';
import { TablesService } from '../tables/tables.service.js';
import { WalletService } from '../wallet/wallet.service.js';

export const RING_SIZE = 10_000;
const DAYS_KEPT = 90;
const MAX_PROPS = 20;
const MAX_STRING = 100;
/** Property keys that could carry personal data are dropped. */
const PII_KEY = /(e-?mail|phone|name|address|ip|password|token|birth|device|lat|lng|location)/i;
const EMAIL_LIKE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const PHONE_LIKE = /\+?\d[\d\s().-]{7,}\d/;

export interface StoredEvent {
  name: string;
  origin: 'client' | 'server';
  /** Salted hash: counts unique users without storing who they are. */
  user: string | null;
  at: number;
  props: Record<string, string | number | boolean>;
}

/** Keeps flat, non-identifying properties only. */
export function sanitizeProps(props: Record<string, unknown> | undefined): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (!props) return out;
  for (const [k, v] of Object.entries(props).slice(0, MAX_PROPS)) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(k) || PII_KEY.test(k)) continue;
    if (typeof v === 'string') {
      if (EMAIL_LIKE.test(v) || PHONE_LIKE.test(v)) continue;
      out[k] = v.slice(0, MAX_STRING);
    } else if ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean') out[k] = v;
  }
  return out;
}

/**
 * Product analytics: batched client events + server funnel events (signup,
 * first hand, purchase, mission claim). In-memory ring buffer + daily
 * aggregates; user ids are stored only as salted hashes, never with PII.
 */
@Injectable()
export class AnalyticsService implements OnModuleInit {
  private readonly ring: StoredEvent[] = [];
  private readonly daily = new Map<string, Map<string, { count: number; users: Set<string> }>>();
  private readonly playedOnce = new Set<string>();
  private readonly salt = process.env.ANALYTICS_SALT ?? randomBytes(16).toString('hex');
  clock: () => number = () => Date.now();

  constructor(
    private readonly tables: TablesService,
    private readonly wallet: WalletService,
  ) {}

  onModuleInit(): void {
    this.wallet.ledger.subscribe((tx) => {
      if (tx.type === 'WELCOME_BONUS') this.track('signup', tx.userId);
      else if (tx.type === 'PURCHASE') this.track('purchase', tx.userId, { chips: tx.amount });
      else if (tx.type === 'PURCHASE_REFUND') this.track('purchase_refund', tx.userId);
    });
    this.tables.onHandFinished((hand) => {
      for (const f of factsFor(hand)) {
        if (this.playedOnce.has(f.userId)) continue;
        this.playedOnce.add(f.userId);
        this.track('first_hand', f.userId, { kind: f.kind });
      }
    });
  }

  private hash(userId: string): string {
    return createHash('sha256').update(`${this.salt}:${userId}`).digest('hex').slice(0, 16);
  }

  private store(e: StoredEvent): void {
    this.ring.push(e);
    if (this.ring.length > RING_SIZE) this.ring.shift();
    const day = new Date(e.at).toISOString().slice(0, 10);
    let d = this.daily.get(day);
    if (!d) {
      this.daily.set(day, (d = new Map()));
      if (this.daily.size > DAYS_KEPT) this.daily.delete(this.daily.keys().next().value!);
    }
    let agg = d.get(e.name);
    if (!agg) d.set(e.name, (agg = { count: 0, users: new Set() }));
    agg.count++;
    if (e.user) agg.users.add(e.user);
  }

  /** Server-side event. */
  track(name: string, userId: string | null, props?: Record<string, unknown>): void {
    this.store({ name, origin: 'server', user: userId ? this.hash(userId) : null, at: this.clock(), props: sanitizeProps(props) });
  }

  /** Client batch (names already validated by the controller schema). */
  ingest(userId: string, events: AnalyticsEventInput[]): number {
    const now = this.clock();
    const user = this.hash(userId);
    for (const e of events) {
      // Client clocks lie: accept up to 24 h in the past, never in the future.
      const at = e.ts && e.ts <= now && now - e.ts < 86_400_000 ? e.ts : now;
      this.store({ name: e.name, origin: 'client', user, at, props: sanitizeProps(e.props) });
    }
    return events.length;
  }

  recent(limit = 100): StoredEvent[] {
    return this.ring.slice(-limit).reverse();
  }

  summary(days = 7, now = this.clock()) {
    const out: { date: string; events: Record<string, { count: number; uniqueUsers: number }> }[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const date = new Date(now - i * 86_400_000).toISOString().slice(0, 10);
      const d = this.daily.get(date);
      const events: Record<string, { count: number; uniqueUsers: number }> = {};
      for (const [name, agg] of d ?? []) events[name] = { count: agg.count, uniqueUsers: agg.users.size };
      out.push({ date, events });
    }
    return { days: out, bufferedEvents: this.ring.length };
  }
}
