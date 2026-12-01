import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  AdjustmentResponse,
  AdminProductItem,
  AdminPurchaseItem,
  AdminRefundItem,
  AdminSubscriptionItem,
  AdminWalletView,
  BillingSyncResponse,
  ChipDebtItem,
  LedgerQuery,
  Page,
  ReconciliationReport,
  AdminLedgerEntry,
  SubscriptionState,
} from '../../contracts/admin.contracts.js';
import { COSMETIC_PRODUCTS, PurchasesService, STORE_CATALOG } from '../purchases/purchases.service.js';
import { NotificationBus } from '../realtime/notification-bus.js';
import { TablesService } from '../tables/tables.service.js';
import { UsersRepository } from '../users/users.repository.js';
import { TX_GROUPS, WALLET_TX_TYPES, WalletService, type WalletTxType } from '../wallet/wallet.service.js';
import { AdminAuditService } from './core/admin-audit.service.js';
import { auditActor, type AdminPrincipal } from './core/admin-auth.guard.js';
import { paginate } from './core/pagination.js';

export const MAX_ADJUSTMENT = 10_000_000;
export const MAX_GRANT = 1_000_000;

@Injectable()
export class AdminEconomyService {
  constructor(
    private readonly wallet: WalletService,
    private readonly purchases: PurchasesService,
    private readonly users: UsersRepository,
    private readonly tables: TablesService,
    private readonly bus: NotificationBus,
    private readonly audit: AdminAuditService,
  ) {}

  private username(userId: string): string | null {
    return this.users.findAnyIncludingDeleted(userId)?.username ?? null;
  }

  private requireUser(userId: string): void {
    const u = this.users.findAnyIncludingDeleted(userId);
    if (!u) throw new NotFoundException('Player not found');
    if (u.status === 'DELETED') throw new ConflictException({ statusCode: 409, message: 'This account was deleted', code: 'PLAYER_DELETED' });
  }

  // -------------------------------------------------------------- wallet --

  walletOf(userId: string): AdminWalletView {
    if (!this.users.findAnyIncludingDeleted(userId)) throw new NotFoundException('Player not found');
    const s = this.wallet.summary(userId);
    const chipsOnTables = this.tables
      .tablesOf(userId)
      .filter((t) => t.config.kind === 'CASH' || t.config.kind === 'PRIVATE')
      .reduce((sum, t) => sum + (t.publicState().players.filter((p) => p.userId === userId).reduce((a, p) => a + p.stack + p.totalCommitted, 0)), 0);
    return {
      userId,
      username: this.username(userId),
      balance: s.balance,
      version: this.wallet.getBalance(userId).version,
      chipDebt: s.chipDebt,
      lifetimePurchasedChips: s.lifetimePurchasedChips,
      lifetimeRewardChips: s.lifetimeRewardChips,
      last30Days: s.last30Days,
      chipsOnTables,
    };
  }

  ledger(q: LedgerQuery & { limit: number }): Page<AdminLedgerEntry> {
    const types: readonly WalletTxType[] | null = q.type
      ? [q.type as WalletTxType]
      : q.group
        ? TX_GROUPS[q.group]
        : null;
    if (q.type && !(WALLET_TX_TYPES as readonly string[]).includes(q.type)) return { items: [], nextCursor: null, total: 0 };
    const rows = this.wallet.feed({ userId: q.userId, types, from: q.from, to: q.to, minAbsAmount: q.minAbsAmount });
    return paginate(rows, q.limit, q.cursor, (r) => r.id);
  }

  reconciliation(now = Date.now()): ReconciliationReport {
    const totals = this.wallet.totals();
    const mismatches = this.wallet.reconcile().map((m) => ({ ...m, diff: m.stored - m.ledger }));
    return { checkedAt: now, wallets: totals.wallets, transactions: totals.transactions, totalBalance: totals.totalBalance, ledgerSum: totals.ledgerSum, mismatches, ok: mismatches.length === 0 };
  }

  debts(): { items: ChipDebtItem[]; totalDebt: number } {
    const items = this.wallet.debts().map((d) => ({ ...d, username: this.username(d.userId) }));
    return { items, totalDebt: items.reduce((s, d) => s + d.debt, 0) };
  }

  /**
   * Compensating ADMIN_ADJUSTMENT row (never a balance edit). Idempotent per
   * key: a replay with the same user and amount returns the first row; other
   * parameters → 409.
   */
  adjust(admin: AdminPrincipal, input: { userId: string; amount: number; reason: string; idempotencyKey: string }): AdjustmentResponse {
    return this.compensate(admin, input, 'adjust');
  }

  /** Reward grant: positive ADMIN_ADJUSTMENT with the same idempotency semantics. */
  grant(admin: AdminPrincipal, input: { userId: string; amount: number; reason: string; idempotencyKey: string }): AdjustmentResponse {
    return this.compensate(admin, input, 'grant');
  }

  private compensate(admin: AdminPrincipal, input: { userId: string; amount: number; reason: string; idempotencyKey: string }, kind: 'adjust' | 'grant'): AdjustmentResponse {
    const key = `admin-${kind}:${input.idempotencyKey}`;
    const prior = this.wallet.byIdempotencyKey(key);
    if (prior) {
      if (prior.userId !== input.userId || prior.amount !== input.amount) {
        throw new ConflictException({ statusCode: 409, message: 'Idempotency key reused with different parameters', code: 'IDEMPOTENCY_KEY_REUSED' });
      }
      return { duplicate: true, transaction: prior, balance: this.wallet.getBalance(input.userId).balance };
    }
    this.requireUser(input.userId);
    const before = this.wallet.getBalance(input.userId).balance;
    const ref = randomUUID();
    const { tx } = this.wallet.apply({ userId: input.userId, amount: input.amount, type: 'ADMIN_ADJUSTMENT', reference: `admin-${kind}:${ref}`, idempotencyKey: key });
    const after = this.wallet.getBalance(input.userId).balance;
    this.audit.record(auditActor(admin), {
      action: kind === 'grant' ? 'REWARD_GRANT' : 'WALLET_ADJUST',
      targetType: 'WALLET',
      targetId: input.userId,
      reason: input.reason,
      before: { balance: before },
      after: { balance: after, amount: input.amount, transactionId: tx.id, reference: tx.reference, idempotencyKey: input.idempotencyKey },
    });
    const fmt = Math.abs(input.amount).toLocaleString('en-US');
    this.bus.notify(input.userId, {
      type: kind === 'grant' ? 'REWARD_GRANTED' : 'WALLET_ADJUSTED',
      category: kind === 'grant' ? 'REWARDS' : 'SYSTEM',
      title: kind === 'grant' ? 'You received chips' : 'Your chip balance was adjusted',
      body: input.amount > 0 ? `${fmt} chips were added to your wallet.` : `${fmt} chips were deducted by PokerVerse support.`,
    });
    return { duplicate: false, transaction: { userId: input.userId, ...tx }, balance: after };
  }

  // ------------------------------------------------------------- billing --

  purchasesList(q: { limit: number; cursor?: string; userId?: string; productId?: string; store?: string; status?: 'FULFILLED' | 'REFUNDED'; from?: number; to?: number }): Page<AdminPurchaseItem> {
    const rows = this.purchases
      .allPurchases()
      .filter(
        (p) =>
          (!q.userId || p.userId === q.userId) &&
          (!q.productId || p.productId === q.productId) &&
          (!q.store || p.store === q.store) &&
          (!q.status || p.status === q.status) &&
          (q.from === undefined || p.purchasedAt >= q.from) &&
          (q.to === undefined || p.purchasedAt <= q.to),
      )
      .map((p) => ({ ...p, username: this.username(p.userId) }));
    return paginate(rows, q.limit, q.cursor, (p) => `${p.userId}:${p.transactionId}:${p.purchasedAt}`);
  }

  refunds(q: { limit: number; cursor?: string }): Page<AdminRefundItem> {
    const rows = this.purchases.refundLog
      .slice()
      .reverse()
      .map((r) => ({ userId: r.userId, username: this.username(r.userId), productId: r.productId, transactionId: maskId(r.transactionId), chips: r.chips, debited: r.debited, debt: r.debt, at: r.at }));
    return paginate(rows, q.limit, q.cursor, (r) => `${r.userId}:${r.transactionId}:${r.at}`);
  }

  subscriptions(q: { limit: number; cursor?: string; state?: SubscriptionState }, now = Date.now()): Page<AdminSubscriptionItem> {
    const rows: AdminSubscriptionItem[] = this.purchases
      .subscriberIds()
      .map((userId) => {
        const d = this.purchases.subscriptionDetails(userId, now);
        const state: SubscriptionState = d.vip.active ? (d.isInGracePeriod ? 'GRACE' : 'ACTIVE') : 'EXPIRED';
        return {
          userId,
          username: this.username(userId),
          productId: d.productId,
          state,
          periodType: d.periodType as AdminSubscriptionItem['periodType'],
          store: d.store as AdminSubscriptionItem['store'],
          expiresAt: d.expiresAt,
          willRenew: d.willRenew,
          billingIssue: d.billingIssue,
          isSandbox: d.isSandbox,
        };
      })
      .filter((s) => (s.productId !== null || s.state !== 'EXPIRED') && (!q.state || s.state === q.state))
      .sort((a, b) => (b.expiresAt ?? Infinity) - (a.expiresAt ?? Infinity));
    return paginate(rows, q.limit, q.cursor, (s) => s.userId);
  }

  products(): { items: AdminProductItem[] } {
    const items: AdminProductItem[] = STORE_CATALOG.map((p) => ({ productId: p.productId, kind: p.kind, chips: p.chips, badge: p.badge }));
    for (const [productId, itemId] of Object.entries(COSMETIC_PRODUCTS)) items.push({ productId, kind: 'COSMETIC', chips: 0, badge: null, itemId });
    return { items };
  }

  async sync(admin: AdminPrincipal, userId: string): Promise<BillingSyncResponse> {
    this.requireUser(userId);
    const before = this.purchases.history(userId).length;
    const r = await this.purchases.sync(userId);
    const after = this.purchases.history(userId).length;
    this.audit.record(auditActor(admin), { action: 'BILLING_SYNC', targetType: 'PURCHASE', targetId: userId, before: { purchases: before }, after: { purchases: after, balance: r.wallet.balance } });
    return { userId, balance: r.wallet.balance, vip: { active: r.vip.active, productId: r.vip.productId, expiresAt: r.vip.expiresAt }, granted: after - before };
  }
}

function maskId(id: string): string {
  return id.length <= 8 ? '****' : `${id.slice(0, 4)}…${id.slice(-4)}`;
}
