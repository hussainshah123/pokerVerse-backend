import { Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import { NotificationBus } from '../realtime/notification-bus.js';
import { Subject } from 'rxjs';
import type {
  PurchaseSyncResponse,
  StoreCatalogItem,
  StoreProductsResponse,
  VipStatus,
} from '../../contracts/game.contracts.js';
import { WalletService } from '../wallet/wallet.service.js';
import { RevenueCatClient, type RcSubscriber } from './revenuecat.client.js';

/**
 * What each store product grants. Prices are NOT here: they come from the
 * stores through the RevenueCat SDK. Create these product ids in RevenueCat
 * (Test Store for development, then App Store Connect / Play Console).
 */
export const STORE_CATALOG: StoreCatalogItem[] = [
  // Product ids as created in the RevenueCat Test Store (ids can't be renamed there).
  { productId: 'samll', kind: 'CHIPS', chips: 5_000, badge: null },
  { productId: 'small', kind: 'CHIPS', chips: 5_000, badge: null },
  { productId: 'medoiun', kind: 'CHIPS', chips: 15_000, badge: 'Popular' },
  { productId: 'medium', kind: 'CHIPS', chips: 15_000, badge: 'Popular' },
  { productId: 'large', kind: 'CHIPS', chips: 50_000, badge: 'Best value' },
  // Recommended ids for App Store Connect / Play Console products.
  { productId: 'chips_small', kind: 'CHIPS', chips: 5_000, badge: null },
  { productId: 'chips_medium', kind: 'CHIPS', chips: 15_000, badge: 'Popular' },
  { productId: 'chips_large', kind: 'CHIPS', chips: 50_000, badge: 'Best value' },
  { productId: 'chips_mega', kind: 'CHIPS', chips: 150_000, badge: null },
  // RevenueCat default template products → VIP.
  { productId: 'monthly', kind: 'VIP', chips: 0, badge: null },
  { productId: 'yearly', kind: 'VIP', chips: 0, badge: 'Save 40%' },
  { productId: 'lifetime', kind: 'VIP', chips: 0, badge: null },
];

export const VIP_ENTITLEMENT = process.env.REVENUECAT_VIP_ENTITLEMENT ?? 'vip';

/** Non-consumable store products that unlock a cosmetic item (spec §13.1 premium avatar / table theme). */
export const COSMETIC_PRODUCTS: Record<string, string> = {
  avatar_tiger: 'avatar_tiger',
  theme_royal_felt: 'felt_royal',
};

export interface PurchaseEvent {
  type: 'GRANTED' | 'REFUNDED' | 'VIP_STARTED' | 'VIP_ENDED';
  userId: string;
  productId: string;
  chips?: number;
}

interface GrantedPurchase {
  productId: string;
  chips: number;
  storeTransactionId: string | null;
  refunded: boolean;
  store: string;
  purchasedAt: number;
}

export type StoreName = 'APP_STORE' | 'PLAY_STORE' | 'TEST_STORE' | 'OTHER';

export function storeName(rc: string | undefined): StoreName {
  if (rc === 'app_store' || rc === 'mac_app_store') return 'APP_STORE';
  if (rc === 'play_store') return 'PLAY_STORE';
  if (rc === 'test_store') return 'TEST_STORE';
  return 'OTHER';
}

/** "abcd…wxyz": enough to match a store receipt, not enough to replay it. */
export function maskTransactionId(id: string): string {
  return id.length <= 8 ? '****' : `${id.slice(0, 4)}…${id.slice(-4)}`;
}

export interface RefundRecord {
  userId: string;
  transactionId: string;
  productId: string;
  chips: number;
  /** Chips taken back now (never more than the balance). */
  debited: number;
  /** Remainder recorded as chip debt. */
  debt: number;
  at: number;
}

/** Google product ids can arrive as "productId:basePlanId". */
function baseProductId(id: string): string {
  return id.split(':')[0];
}

@Injectable()
export class PurchasesService implements OnModuleInit {
  private readonly log = new Logger(PurchasesService.name);
  private readonly catalog = new Map(STORE_CATALOG.map((i) => [i.productId, i]));
  private readonly vip = new Map<string, VipStatus>();
  /** Serialize syncs per user so two concurrent calls can't race the grants. */
  private readonly inflight = new Map<string, Promise<PurchaseSyncResponse>>();
  /** Chip purchases we fulfilled, per user, by RevenueCat transaction id. */
  private readonly granted = new Map<string, Map<string, GrantedPurchase>>();
  private readonly cosmeticOwned = new Map<string, Set<string>>();
  private readonly snapshots = new Map<string, RcSubscriber>();
  readonly refundLog: RefundRecord[] = [];
  /** VIP turned on/off (cosmetics unequips VIP-only items). */
  readonly vipChanges = new Subject<{ userId: string; active: boolean }>();
  /** Non-consumable cosmetic granted or revoked by the store. */
  readonly cosmeticEntitlements = new Subject<{ userId: string; itemId: string; granted: boolean; transactionId: string }>();
  /** A chip purchase was refunded and reversed. */
  readonly refunds = new Subject<RefundRecord>();
  /** Purchase lifecycle for notifications (GRANTED / REFUNDED / VIP_STARTED / VIP_ENDED). */
  readonly events = new Subject<PurchaseEvent>();

  constructor(
    private readonly rc: RevenueCatClient,
    private readonly wallet: WalletService,
    @Optional() private readonly bus?: NotificationBus,
  ) {}

  /** Purchase lifecycle → player notifications (inbox + push). */
  onModuleInit(): void {
    const bus = this.bus;
    if (!bus) return;
    const fmt = (n: number) => n.toLocaleString('en-US');
    this.events.subscribe((e) => {
      const data = { productId: e.productId, ...(e.chips ? { chips: String(e.chips) } : {}) };
      if (e.type === 'GRANTED') bus.notify(e.userId, { type: 'PURCHASE_GRANTED', category: 'PURCHASES', title: 'Chips added', body: `${fmt(e.chips ?? 0)} chips are in your wallet`, data });
      else if (e.type === 'REFUNDED') bus.notify(e.userId, { type: 'PURCHASE_REFUNDED', category: 'PURCHASES', title: 'Purchase refunded', body: `The refunded ${fmt(e.chips ?? 0)} chips were taken back`, data });
      else if (e.type === 'VIP_STARTED') bus.notify(e.userId, { type: 'VIP_STARTED', category: 'PURCHASES', title: 'Welcome to VIP', body: 'Your VIP frames, card backs and extra mission are unlocked', data });
      else bus.notify(e.userId, { type: 'VIP_ENDED', category: 'PURCHASES', title: 'VIP ended', body: 'Your VIP benefits have ended. Your VIP items stay in your collection.', data });
    });
  }

  products(): StoreProductsResponse {
    return { items: STORE_CATALOG, vipEntitlement: VIP_ENTITLEMENT };
  }

  vipStatus(userId: string): VipStatus {
    const v = this.vip.get(userId);
    if (v?.active && v.expiresAt !== null && v.expiresAt <= Date.now()) return { active: false, expiresAt: v.expiresAt, productId: v.productId };
    return v ?? { active: false, expiresAt: null, productId: null };
  }

  /**
   * Re-read the user's purchases from RevenueCat (source of truth) and apply
   * anything not yet fulfilled. Safe to call any number of times: each store
   * transaction credits chips exactly once (idempotency key = RC transaction id).
   */
  sync(userId: string): Promise<PurchaseSyncResponse> {
    const running = this.inflight.get(userId);
    if (running) return running;
    const p = this.doSync(userId).finally(() => this.inflight.delete(userId));
    this.inflight.set(userId, p);
    return p;
  }

  private async doSync(userId: string): Promise<PurchaseSyncResponse> {
    const sub = await this.rc.getSubscriber(userId);
    return this.apply(userId, sub);
  }

  /** Pure application of a subscriber snapshot (exported for tests). */
  apply(userId: string, sub: RcSubscriber, now = Date.now()): PurchaseSyncResponse {
    const allowSandbox = process.env.ALLOW_SANDBOX_PURCHASES === 'true';
    const granted: PurchaseSyncResponse['granted'] = [];
    const mine = this.granted.get(userId) ?? new Map<string, GrantedPurchase>();
    this.granted.set(userId, mine);
    const present = new Set<string>();
    const cosmeticsNow = new Map<string, string>();

    for (const [rawId, txs] of Object.entries(sub.non_subscriptions ?? {})) {
      for (const tx of txs) present.add(tx.id);
      const pid = baseProductId(rawId);
      const cosmetic = COSMETIC_PRODUCTS[pid];
      if (cosmetic) {
        const valid = txs.find((t) => allowSandbox || !t.is_sandbox);
        if (valid) cosmeticsNow.set(cosmetic, valid.id);
        continue;
      }
      const item = this.catalog.get(pid);
      if (!item || item.kind !== 'CHIPS') continue;
      for (const tx of txs) {
        if (tx.is_sandbox && !allowSandbox) continue;
        if (mine.get(tx.id)?.refunded) continue; // never re-credit a reversed purchase
        const { duplicate } = this.wallet.apply({
          userId,
          amount: item.chips,
          type: 'PURCHASE',
          reference: `revenuecat:${item.productId}`,
          idempotencyKey: `rc:${tx.id}`,
        });
        if (!mine.has(tx.id)) {
          mine.set(tx.id, {
            productId: item.productId,
            chips: item.chips,
            storeTransactionId: tx.store_transaction_id ?? null,
            refunded: false,
            store: tx.store,
            purchasedAt: Date.parse(tx.purchase_date) || now,
          });
        }
        if (!duplicate) {
          granted.push({ productId: item.productId, chips: item.chips, transactionId: tx.id });
          this.events.next({ type: 'GRANTED', userId, productId: item.productId, chips: item.chips });
          this.log.log(`Granted ${item.chips} chips for ${item.productId} (${tx.store})`);
        }
      }
    }

    // RevenueCat drops refunded/revoked one-time purchases from the subscriber:
    // anything we fulfilled that is gone now gets reversed (refund policy below).
    for (const [txId, g] of mine) if (!g.refunded && !present.has(txId)) this.reverse(userId, txId, g, now);

    // Non-consumable cosmetics follow the store state (granted / revoked).
    const owned = this.cosmeticOwned.get(userId) ?? new Set<string>();
    for (const [itemId, txId] of cosmeticsNow) {
      if (!owned.has(itemId)) this.cosmeticEntitlements.next({ userId, itemId, granted: true, transactionId: txId });
    }
    for (const itemId of owned) {
      if (!cosmeticsNow.has(itemId)) this.cosmeticEntitlements.next({ userId, itemId, granted: false, transactionId: '' });
    }
    this.cosmeticOwned.set(userId, new Set(cosmeticsNow.keys()));

    this.snapshots.set(userId, sub);
    const before = this.vipStatus(userId).active;
    const vip = this.computeVip(sub, now, allowSandbox);
    this.vip.set(userId, vip);
    if (before !== vip.active) {
      this.vipChanges.next({ userId, active: vip.active });
      this.events.next({ type: vip.active ? 'VIP_STARTED' : 'VIP_ENDED', userId, productId: vip.productId ?? '' });
    }
    return { wallet: this.wallet.getBalance(userId), vip, granted };
  }

  /**
   * A store webhook named a refunded transaction (store transaction id or
   * RevenueCat id). Reverses it even if the subscriber snapshot still lists it.
   */
  refundTransaction(userId: string, transactionId: string, now = Date.now()): RefundRecord | null {
    const mine = this.granted.get(userId);
    if (!mine) return null;
    for (const [txId, g] of mine) {
      if (!g.refunded && (txId === transactionId || g.storeTransactionId === transactionId)) return this.reverse(userId, txId, g, now);
    }
    return null;
  }

  /** GET /v1/purchases/history: verified chip purchases, newest first. */
  history(userId: string) {
    return [...(this.granted.get(userId) ?? new Map<string, GrantedPurchase>())]
      .map(([txId, g]) => ({
        productId: g.productId,
        kind: 'CHIPS' as const,
        chips: g.chips,
        store: storeName(g.store),
        transactionId: maskTransactionId(txId),
        purchasedAt: g.purchasedAt,
        status: g.refunded ? ('REFUNDED' as const) : ('FULFILLED' as const),
      }))
      .sort((a, b) => b.purchasedAt - a.purchasedAt);
  }

  /** GET /v1/subscriptions/me/details: from the last RevenueCat snapshot (sync first for fresh data). */
  subscriptionDetails(userId: string, now = Date.now()) {
    const vip = this.vipStatus(userId);
    const sub = this.snapshots.get(userId);
    const s = vip.productId ? Object.entries(sub?.subscriptions ?? {}).find(([id]) => baseProductId(id) === vip.productId)?.[1] : undefined;
    const lifetime = vip.active && vip.expiresAt === null;
    const periodType = lifetime ? 'LIFETIME' : vip.productId?.includes('year') ? 'YEARLY' : vip.productId ? 'MONTHLY' : null;
    const grace = s?.grace_period_expires_date ? Date.parse(s.grace_period_expires_date) : null;
    return {
      vip,
      productId: vip.productId,
      periodType,
      store: s ? storeName(s.store) : lifetime ? 'OTHER' : null,
      purchasedAt: s ? Date.parse(s.purchase_date) || null : null,
      expiresAt: vip.expiresAt,
      willRenew: !!s && !s.unsubscribe_detected_at && !s.billing_issues_detected_at && !s.refunded_at,
      billingIssue: !!s?.billing_issues_detected_at,
      isInGracePeriod: grace !== null && grace > now,
      isSandbox: !!s?.is_sandbox,
      managementUrl: sub?.management_url ?? null,
    };
  }

  // ------------------------------------------------------------ admin --

  /** Every fulfilled chip purchase across users, newest first. */
  allPurchases(): (ReturnType<PurchasesService['history']>[number] & { userId: string })[] {
    const out: (ReturnType<PurchasesService['history']>[number] & { userId: string })[] = [];
    for (const userId of this.granted.keys()) for (const h of this.history(userId)) out.push({ ...h, userId });
    return out.sort((a, b) => b.purchasedAt - a.purchasedAt);
  }

  /** Users with VIP state or a RevenueCat snapshot (subscription review). */
  subscriberIds(): string[] {
    return [...new Set([...this.vip.keys(), ...this.snapshots.keys()])];
  }

  activeVipCount(now = Date.now()): number {
    let n = 0;
    for (const v of this.vip.values()) if (v.active && (v.expiresAt === null || v.expiresAt > now)) n++;
    return n;
  }

    refundsOf(userId: string): RefundRecord[] {
    return this.refundLog.filter((r) => r.userId === userId);
  }

  /**
   * Fair refund policy (spec §12.4 / §13.6): take back the refunded chips with
   * one ledger row `refund:<rcTxId>`, but never push the balance below zero.
   * Chips already spent become a chip debt that later rewards, prizes and
   * purchases pay off first (table cash-outs are exempt, so a player is never
   * stranded mid-session). Nothing is confiscated from live table stacks, and
   * the account is only flagged for review (refund log), never auto-banned.
   */
  private reverse(userId: string, txId: string, g: GrantedPurchase, now: number): RefundRecord {
    g.refunded = true;
    const r = this.wallet.debitWithDebt({
      userId,
      amount: g.chips,
      type: 'PURCHASE_REFUND',
      reference: `revenuecat-refund:${g.productId}`,
      idempotencyKey: `refund:${txId}`,
    });
    const rec: RefundRecord = { userId, transactionId: txId, productId: g.productId, chips: g.chips, debited: r.debited, debt: r.debt, at: now };
    if (!r.duplicate) {
      this.refundLog.push(rec);
      this.refunds.next(rec);
      this.events.next({ type: 'REFUNDED', userId, productId: g.productId, chips: g.chips });
      this.log.warn(`Reversed refunded ${g.productId}: debited ${r.debited}, debt ${r.debt}`);
    }
    return rec;
  }

  private computeVip(sub: RcSubscriber, now: number, allowSandbox: boolean): VipStatus {
    let best: VipStatus = { active: false, expiresAt: null, productId: null };
    const consider = (productId: string, expires: string | null) => {
      const exp = expires ? Date.parse(expires) : null;
      if (exp !== null && exp <= now) return;
      if (!best.active || exp === null || (best.expiresAt !== null && exp > best.expiresAt)) {
        best = { active: true, expiresAt: exp, productId };
      }
    };
    // Any active RevenueCat entitlement unlocks VIP (cosmetic/convenience only, spec §13.7).
    for (const e of Object.values(sub.entitlements ?? {})) consider(baseProductId(e.product_identifier), e.expires_date);
    for (const [rawId, s] of Object.entries(sub.subscriptions ?? {})) {
      const item = this.catalog.get(baseProductId(rawId));
      if (item?.kind !== 'VIP' || s.refunded_at || (s.is_sandbox && !allowSandbox)) continue;
      consider(item.productId, s.expires_date);
    }
    for (const [rawId, txs] of Object.entries(sub.non_subscriptions ?? {})) {
      const item = this.catalog.get(baseProductId(rawId));
      if (item?.kind === 'VIP' && txs.some((t) => allowSandbox || !t.is_sandbox)) consider(item.productId, null); // lifetime
    }
    return best;
  }
}
