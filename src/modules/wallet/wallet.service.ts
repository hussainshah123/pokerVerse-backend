import { BadRequestException, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Subject } from 'rxjs';
import type { WalletTransactionView } from '../../contracts/game.contracts.js';

/**
 * Every way chips can move. There is deliberately NO player-to-player
 * transfer/gift type: each row touches exactly one user, and the only way
 * chips pass between players is poker hand settlement inside a table
 * (buy-in -> stacks -> cash-out). See wallet/no-transfer.policy.spec.ts.
 */
export const WALLET_TX_TYPES = [
  'WELCOME_BONUS',
  'DAILY_REWARD',
  'TABLE_BUY_IN',
  'TABLE_CASH_OUT',
  'PURCHASE',
  'ADMIN_ADJUSTMENT',
  'LEVEL_UP_REWARD',
  'ACHIEVEMENT_REWARD',
  'MISSION_REWARD',
  'SEASON_REWARD',
  'EVENT_REWARD',
  'TOURNAMENT_ENTRY',
  'TOURNAMENT_REFUND',
  'TOURNAMENT_PRIZE',
  'PURCHASE_REFUND',
  'CHIP_DEBT_REPAYMENT',
  'AD_REWARD',
] as const;
export type WalletTxType = (typeof WALLET_TX_TYPES)[number];

export type TxGroup = 'PURCHASE' | 'REWARD' | 'TABLE' | 'REFUND' | 'ALL';
export const TX_GROUPS: Record<Exclude<TxGroup, 'ALL'>, readonly WalletTxType[]> = {
  PURCHASE: ['PURCHASE'],
  REWARD: ['WELCOME_BONUS', 'DAILY_REWARD', 'LEVEL_UP_REWARD', 'ACHIEVEMENT_REWARD', 'MISSION_REWARD', 'SEASON_REWARD', 'EVENT_REWARD', 'TOURNAMENT_PRIZE', 'AD_REWARD', 'ADMIN_ADJUSTMENT'],
  TABLE: ['TABLE_BUY_IN', 'TABLE_CASH_OUT', 'TOURNAMENT_ENTRY', 'TOURNAMENT_REFUND'],
  REFUND: ['PURCHASE_REFUND', 'CHIP_DEBT_REPAYMENT'],
};

/** Credits that do NOT pay off chip debt: the player's own chips coming back. */
const DEBT_EXEMPT: ReadonlySet<WalletTxType> = new Set(['TABLE_CASH_OUT', 'TOURNAMENT_REFUND']);

interface Wallet {
  userId: string;
  balance: number;
  version: number;
}

interface WalletTx {
  id: string;
  userId: string;
  type: WalletTxType;
  amount: number;
  balanceAfter: number;
  reference: string;
  idempotencyKey: string;
  createdAt: number;
}

export type AdminLedgerRow = WalletTransactionView & { userId: string };

export class InsufficientFundsError extends BadRequestException {
  constructor() {
    super({ statusCode: 400, error: 'Bad Request', code: 'INSUFFICIENT_CHIPS', message: 'Insufficient chips' });
  }
}

export interface LedgerEvent {
  userId: string;
  type: WalletTxType;
  amount: number;
  balanceAfter: number;
  reference: string;
  createdAt: number;
}

/**
 * Virtual-chip ledger (soft currency, no cash value).
 *
 * - Integer chips only; balances can never go negative.
 * - Every movement is an immutable ledger row with `balanceAfter`.
 * - `idempotencyKey` is unique: replaying a key returns the original row and
 *   never moves chips twice (purchase fulfillment, hand settlement, rewards).
 *
 * In-memory implementation of the `wallets` / `wallet_transactions` tables.
 * All mutation is synchronous, so each call is atomic on Node's event loop;
 * the PostgreSQL version must do the same inside one transaction with
 * `SELECT ... FOR UPDATE` (or an optimistic `version` check).
 */
@Injectable()
export class WalletService {
  private readonly wallets = new Map<string, Wallet>();
  private readonly txs: WalletTx[] = [];
  private readonly byKey = new Map<string, WalletTx>();
  readonly changes = new Subject<{ userId: string; balance: number; version: number }>();
  /** Every new ledger row (not replays). Analytics / economy monitoring listen. */
  readonly ledger = new Subject<LedgerEvent>();
  /** Chips owed after a refunded purchase that could not be fully reversed. */
  private readonly debt = new Map<string, number>();

  ensureWallet(userId: string): Wallet {
    let w = this.wallets.get(userId);
    if (!w) {
      w = { userId, balance: 0, version: 0 };
      this.wallets.set(userId, w);
    }
    return w;
  }

  getBalance(userId: string): { balance: number; version: number } {
    const w = this.ensureWallet(userId);
    return { balance: w.balance, version: w.version };
  }

  /**
   * Apply a signed delta exactly once per idempotency key.
   * Returns `{ tx, duplicate }`; throws InsufficientFundsError on overdraft.
   */
  apply(input: {
    userId: string;
    amount: number;
    type: WalletTxType;
    reference: string;
    idempotencyKey: string;
  }): { tx: WalletTransactionView; duplicate: boolean } {
    if (!Number.isSafeInteger(input.amount) || input.amount === 0) {
      throw new BadRequestException('Amount must be a non-zero integer');
    }
    const existing = this.byKey.get(input.idempotencyKey);
    if (existing) {
      if (existing.userId !== input.userId || existing.amount !== input.amount) {
        throw new BadRequestException('Idempotency key reused with different parameters');
      }
      return { tx: this.view(existing), duplicate: true };
    }
    const w = this.ensureWallet(input.userId);
    const next = w.balance + input.amount;
    if (next < 0) throw new InsufficientFundsError();
    w.balance = next;
    w.version++;
    const tx: WalletTx = {
      id: randomUUID(),
      userId: input.userId,
      type: input.type,
      amount: input.amount,
      balanceAfter: next,
      reference: input.reference,
      idempotencyKey: input.idempotencyKey,
      createdAt: Date.now(),
    };
    this.txs.push(tx);
    this.byKey.set(tx.idempotencyKey, tx);
    this.repayDebt(w, tx);
    this.changes.next({ userId: w.userId, balance: w.balance, version: w.version });
    this.ledger.next({ userId: tx.userId, type: tx.type, amount: tx.amount, balanceAfter: tx.balanceAfter, reference: tx.reference, createdAt: tx.createdAt });
    return { tx: this.view(tx), duplicate: false };
  }

  /** Was this idempotency key already applied? */
  hasKey(idempotencyKey: string): boolean {
    return this.byKey.has(idempotencyKey);
  }

  chipDebt(userId: string): number {
    return this.debt.get(userId) ?? 0;
  }

  /**
   * Debit up to `amount`, never below zero (refund reversals). Whatever the
   * balance can't cover is recorded as chip debt, paid off automatically by
   * later credits (rewards, prizes, purchases; not table cash-outs).
   * Idempotent per key. Returns what was debited now and what became debt.
   */
  debitWithDebt(input: { userId: string; amount: number; type: WalletTxType; reference: string; idempotencyKey: string }): {
    debited: number;
    debt: number;
    duplicate: boolean;
  } {
    if (!Number.isSafeInteger(input.amount) || input.amount <= 0) throw new BadRequestException('Amount must be a positive integer');
    const debtKey = `${input.idempotencyKey}#debt`;
    if (this.byKey.has(input.idempotencyKey) || this.debtKeys.has(debtKey)) {
      return { debited: -(this.byKey.get(input.idempotencyKey)?.amount ?? 0), debt: this.debtKeys.get(debtKey) ?? 0, duplicate: true };
    }
    const w = this.ensureWallet(input.userId);
    const debited = Math.min(w.balance, input.amount);
    const owed = input.amount - debited;
    if (debited > 0) this.apply({ ...input, amount: -debited });
    if (owed > 0) this.debt.set(input.userId, this.chipDebt(input.userId) + owed);
    this.debtKeys.set(debtKey, owed);
    return { debited, debt: owed, duplicate: false };
  }

  private readonly debtKeys = new Map<string, number>();

  private repayDebt(w: Wallet, credit: WalletTx): void {
    const owed = this.debt.get(w.userId) ?? 0;
    if (owed <= 0 || credit.amount <= 0 || DEBT_EXEMPT.has(credit.type) || credit.type === 'CHIP_DEBT_REPAYMENT') return;
    const pay = Math.min(owed, credit.amount, w.balance);
    if (pay <= 0) return;
    if (owed - pay > 0) this.debt.set(w.userId, owed - pay);
    else this.debt.delete(w.userId);
    w.balance -= pay;
    w.version++;
    const tx: WalletTx = {
      id: randomUUID(),
      userId: w.userId,
      type: 'CHIP_DEBT_REPAYMENT',
      amount: -pay,
      balanceAfter: w.balance,
      reference: `debt:${credit.id}`,
      idempotencyKey: `debt:${credit.idempotencyKey}`,
      createdAt: Date.now(),
    };
    this.txs.push(tx);
    this.byKey.set(tx.idempotencyKey, tx);
    this.ledger.next({ userId: tx.userId, type: tx.type, amount: tx.amount, balanceAfter: tx.balanceAfter, reference: tx.reference, createdAt: tx.createdAt });
  }

  /** Newest first. `cursor` is the id of the last item of the previous page. */
  listTransactions(
    userId: string,
    limit: number,
    cursor?: string,
    filter: { group?: TxGroup; from?: number; to?: number } = {},
  ): { items: WalletTransactionView[]; nextCursor: string | null } {
    const types = filter.group && filter.group !== 'ALL' ? TX_GROUPS[filter.group] : null;
    const mine = this.txs
      .filter(
        (t) =>
          t.userId === userId &&
          (!types || types.includes(t.type)) &&
          (filter.from === undefined || t.createdAt >= filter.from) &&
          (filter.to === undefined || t.createdAt <= filter.to),
      )
      .reverse();
    let start = 0;
    if (cursor) {
      const idx = mine.findIndex((t) => t.id === cursor);
      start = idx === -1 ? mine.length : idx + 1;
    }
    const page = mine.slice(start, start + limit);
    const nextCursor = start + limit < mine.length ? page[page.length - 1].id : null;
    return { items: page.map((t) => this.view(t)), nextCursor };
  }

  /** GET /v1/wallet/summary */
  summary(userId: string, now = Date.now()) {
    let purchased = 0;
    let rewards = 0;
    let inflow = 0;
    let outflow = 0;
    for (const t of this.txs) {
      if (t.userId !== userId) continue;
      if (t.type === 'PURCHASE') purchased += t.amount;
      if (t.type === 'PURCHASE_REFUND') purchased += t.amount;
      if (TX_GROUPS.REWARD.includes(t.type)) rewards += t.amount;
      if (now - t.createdAt <= 30 * 86_400_000) {
        if (t.amount > 0) inflow += t.amount;
        else outflow -= t.amount;
      }
    }
    return {
      balance: this.getBalance(userId).balance,
      chipDebt: this.chipDebt(userId),
      lifetimePurchasedChips: Math.max(0, purchased),
      lifetimeRewardChips: rewards,
      last30Days: { in: inflow, out: outflow },
    };
  }

  // ------------------------------------------------------------ admin --

  /** Ledger rows across all users, newest first (admin feed, filters applied before paging). */
  feed(filter: { userId?: string; types?: readonly WalletTxType[] | null; from?: number; to?: number; minAbsAmount?: number } = {}): AdminLedgerRow[] {
    const out: AdminLedgerRow[] = [];
    for (let i = this.txs.length - 1; i >= 0; i--) {
      const t = this.txs[i];
      if (filter.userId && t.userId !== filter.userId) continue;
      if (filter.types && !filter.types.includes(t.type)) continue;
      if (filter.from !== undefined && t.createdAt < filter.from) continue;
      if (filter.to !== undefined && t.createdAt > filter.to) continue;
      if (filter.minAbsAmount !== undefined && Math.abs(t.amount) < filter.minAbsAmount) continue;
      out.push({ userId: t.userId, ...this.view(t) });
    }
    return out;
  }

  /** The row applied under this idempotency key, if any. */
  byIdempotencyKey(key: string): AdminLedgerRow | null {
    const t = this.byKey.get(key);
    return t ? { userId: t.userId, ...this.view(t) } : null;
  }

  totals(): { wallets: number; transactions: number; totalBalance: number; ledgerSum: number; totalDebt: number } {
    let totalBalance = 0;
    for (const w of this.wallets.values()) totalBalance += w.balance;
    let ledgerSum = 0;
    for (const t of this.txs) ledgerSum += t.amount;
    let totalDebt = 0;
    for (const d of this.debt.values()) totalDebt += d;
    return { wallets: this.wallets.size, transactions: this.txs.length, totalBalance, ledgerSum, totalDebt };
  }

  debts(): { userId: string; debt: number; balance: number }[] {
    return [...this.debt.entries()].map(([userId, debt]) => ({ userId, debt, balance: this.getBalance(userId).balance })).sort((a, b) => b.debt - a.debt);
  }

  /** Ledger replay must equal the stored balance for every wallet. */
  reconcile(): { userId: string; stored: number; ledger: number }[] {
    const sums = new Map<string, number>();
    for (const t of this.txs) sums.set(t.userId, (sums.get(t.userId) ?? 0) + t.amount);
    const mismatches: { userId: string; stored: number; ledger: number }[] = [];
    for (const w of this.wallets.values()) {
      const ledger = sums.get(w.userId) ?? 0;
      if (ledger !== w.balance) mismatches.push({ userId: w.userId, stored: w.balance, ledger });
    }
    return mismatches;
  }

  private view(t: WalletTx): WalletTransactionView {
    return {
      id: t.id,
      type: t.type,
      amount: t.amount,
      balanceAfter: t.balanceAfter,
      reference: t.reference,
      createdAt: t.createdAt,
    };
  }
}
