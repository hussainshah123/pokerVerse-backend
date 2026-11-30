import { WalletService, InsufficientFundsError } from './wallet.service.js';

describe('WalletService', () => {
  let wallet: WalletService;
  beforeEach(() => (wallet = new WalletService()));

  const credit = (key: string, amount = 1000) =>
    wallet.apply({ userId: 'u1', amount, type: 'WELCOME_BONUS', reference: 'test', idempotencyKey: key });

  it('credits exactly once per idempotency key', () => {
    expect(credit('k1').duplicate).toBe(false);
    expect(credit('k1').duplicate).toBe(true);
    expect(wallet.getBalance('u1')).toEqual({ balance: 1000, version: 1 });
  });

  it('rejects a reused key with different parameters', () => {
    credit('k1');
    expect(() => credit('k1', 5)).toThrow();
  });

  it('never goes negative', () => {
    credit('k1', 100);
    expect(() =>
      wallet.apply({ userId: 'u1', amount: -101, type: 'TABLE_BUY_IN', reference: 't', idempotencyKey: 'b1' }),
    ).toThrow(InsufficientFundsError);
    expect(wallet.getBalance('u1').balance).toBe(100);
  });

  it('rejects fractional amounts', () => {
    expect(() => credit('k1', 1.5)).toThrow();
  });

  it('paginates newest first and reconciles', () => {
    for (let i = 0; i < 5; i++) credit(`k${i}`, 10 + i);
    const p1 = wallet.listTransactions('u1', 2);
    expect(p1.items.map((t) => t.amount)).toEqual([14, 13]);
    const p2 = wallet.listTransactions('u1', 2, p1.nextCursor!);
    expect(p2.items.map((t) => t.amount)).toEqual([12, 11]);
    const p3 = wallet.listTransactions('u1', 2, p2.nextCursor!);
    expect(p3).toEqual({ items: [expect.objectContaining({ amount: 10 })], nextCursor: null });
    expect(wallet.reconcile()).toEqual([]);
  });
});

describe('WalletService chip debt, filters and summary', () => {
  let wallet: WalletService;
  beforeEach(() => (wallet = new WalletService()));
  const credit = (key: string, amount: number, type: 'PURCHASE' | 'DAILY_REWARD' | 'TABLE_CASH_OUT' = 'PURCHASE') =>
    wallet.apply({ userId: 'u1', amount, type, reference: 't', idempotencyKey: key });

  it('debits what the balance covers and records the rest as debt (never negative)', () => {
    credit('p1', 5_000);
    wallet.apply({ userId: 'u1', amount: -4_000, type: 'TABLE_BUY_IN', reference: 't', idempotencyKey: 'b1' });
    const r = wallet.debitWithDebt({ userId: 'u1', amount: 5_000, type: 'PURCHASE_REFUND', reference: 'r', idempotencyKey: 'refund:tx1' });
    expect(r).toEqual({ debited: 1_000, debt: 4_000, duplicate: false });
    expect(wallet.getBalance('u1').balance).toBe(0);
    expect(wallet.chipDebt('u1')).toBe(4_000);
    expect(wallet.debitWithDebt({ userId: 'u1', amount: 5_000, type: 'PURCHASE_REFUND', reference: 'r', idempotencyKey: 'refund:tx1' }).duplicate).toBe(true);
    expect(wallet.chipDebt('u1')).toBe(4_000);
  });

  it('pays debt from later rewards/purchases but not from table cash-outs', () => {
    wallet.debitWithDebt({ userId: 'u1', amount: 3_000, type: 'PURCHASE_REFUND', reference: 'r', idempotencyKey: 'refund:tx2' });
    credit('co', 1_000, 'TABLE_CASH_OUT');
    expect(wallet.getBalance('u1').balance).toBe(1_000);
    credit('d1', 2_000, 'DAILY_REWARD');
    expect(wallet.getBalance('u1').balance).toBe(1_000);
    expect(wallet.chipDebt('u1')).toBe(1_000);
    credit('d2', 2_500, 'DAILY_REWARD');
    expect(wallet.getBalance('u1').balance).toBe(2_500);
    expect(wallet.chipDebt('u1')).toBe(0);
    expect(wallet.reconcile()).toEqual([]);
  });

  it('filters history by group and time, and summarizes', () => {
    credit('p', 5_000);
    credit('d', 1_000, 'DAILY_REWARD');
    wallet.apply({ userId: 'u1', amount: -2_000, type: 'TABLE_BUY_IN', reference: 't', idempotencyKey: 'b' });
    expect(wallet.listTransactions('u1', 10, undefined, { group: 'REWARD' }).items.map((t) => t.type)).toEqual(['DAILY_REWARD']);
    expect(wallet.listTransactions('u1', 10, undefined, { group: 'TABLE' }).items).toHaveLength(1);
    expect(wallet.listTransactions('u1', 10, undefined, { from: Date.now() + 60_000 }).items).toHaveLength(0);
    expect(wallet.summary('u1')).toMatchObject({ balance: 4_000, lifetimePurchasedChips: 5_000, lifetimeRewardChips: 1_000, last30Days: { in: 6_000, out: 2_000 } });
  });

  it('InsufficientFundsError carries code INSUFFICIENT_CHIPS', () => {
    try {
      wallet.apply({ userId: 'u1', amount: -1, type: 'TABLE_BUY_IN', reference: 't', idempotencyKey: 'x' });
    } catch (e) {
      expect((e as InsufficientFundsError).getResponse()).toMatchObject({ code: 'INSUFFICIENT_CHIPS', statusCode: 400 });
    }
    expect.assertions(1);
  });
});
