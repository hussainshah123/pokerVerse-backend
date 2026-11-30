import { WalletService } from '../wallet/wallet.service.js';
import { PurchasesService } from './purchases.service.js';
import type { RcSubscriber, RevenueCatClient } from './revenuecat.client.js';

const tx = (id: string, sandbox = true) => ({ id, purchase_date: '2026-11-30T00:00:00Z', store: 'test_store', is_sandbox: sandbox });
const empty = (): RcSubscriber => ({ non_subscriptions: {}, subscriptions: {}, entitlements: {} });

describe('PurchasesService', () => {
  let wallet: WalletService;
  let svc: PurchasesService;
  const rc = { getSubscriber: vi.fn() } as unknown as RevenueCatClient & { getSubscriber: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    process.env.ALLOW_SANDBOX_PURCHASES = 'true';
    wallet = new WalletService();
    svc = new PurchasesService(rc, wallet);
  });

  it('credits each consumable transaction exactly once', () => {
    const sub = { ...empty(), non_subscriptions: { chips_medium: [tx('t1')], 'chips_small:base': [tx('t2')] } };
    const first = svc.apply('u1', sub);
    expect(first.granted.map((g) => g.chips).sort((a, b) => a - b)).toEqual([5_000, 15_000]);
    expect(first.wallet.balance).toBe(20_000);
    const again = svc.apply('u1', sub);
    expect(again.granted).toEqual([]);
    expect(again.wallet.balance).toBe(20_000);
  });

  it('ignores unknown products and sandbox purchases when sandbox is off', () => {
    process.env.ALLOW_SANDBOX_PURCHASES = 'false';
    const r = svc.apply('u1', { ...empty(), non_subscriptions: { chips_large: [tx('s1', true)], weird: [tx('w1', false)] } });
    expect(r.granted).toEqual([]);
    expect(r.wallet.balance).toBe(0);
  });

  it('derives VIP from active entitlements and subscriptions, not expired ones', () => {
    const now = Date.parse('2026-11-30T00:00:00Z');
    const expired = svc.apply('u1', { ...empty(), subscriptions: { monthly: { expires_date: '2026-11-01T00:00:00Z', purchase_date: '', store: 'test_store', is_sandbox: true, unsubscribe_detected_at: null } } }, now);
    expect(expired.vip.active).toBe(false);
    const active = svc.apply('u1', { ...empty(), entitlements: { pro: { expires_date: '2026-12-30T00:00:00Z', product_identifier: 'monthly', purchase_date: '' } } }, now);
    expect(active.vip).toEqual({ active: true, expiresAt: Date.parse('2026-12-30T00:00:00Z'), productId: 'monthly' });
    const lifetime = svc.apply('u2', { ...empty(), non_subscriptions: { lifetime: [tx('l1')] } }, now);
    expect(lifetime.vip).toEqual({ active: true, expiresAt: null, productId: 'lifetime' });
  });

  it('coalesces concurrent syncs for the same user', async () => {
    rc.getSubscriber.mockResolvedValue({ ...empty(), non_subscriptions: { chips_small: [tx('c1')] } });
    const [a, b] = await Promise.all([svc.sync('u1'), svc.sync('u1')]);
    expect(a).toBe(b);
    expect(rc.getSubscriber).toHaveBeenCalledTimes(1);
    expect(wallet.getBalance('u1').balance).toBe(5_000);
  });
});

describe('PurchasesService refunds, VIP lifecycle and receipts', () => {
  let wallet: WalletService;
  let svc: PurchasesService;
  const rc = { getSubscriber: vi.fn() } as unknown as RevenueCatClient;
  const t = (id: string) => ({ id, purchase_date: '2026-11-20T00:00:00Z', store: 'app_store', is_sandbox: false, store_transaction_id: `store-${id}` });

  beforeEach(() => {
    process.env.ALLOW_SANDBOX_PURCHASES = 'false';
    wallet = new WalletService();
    svc = new PurchasesService(rc, wallet);
  });

  it('reverses a chip purchase that disappeared from RevenueCat, once, never below zero', () => {
    const events: string[] = [];
    svc.events.subscribe((e) => events.push(e.type));
    svc.apply('u1', { ...empty(), non_subscriptions: { chips_medium: [t('a1')] } });
    wallet.apply({ userId: 'u1', amount: -10_000, type: 'TABLE_BUY_IN', reference: 't', idempotencyKey: 'b1' });
    svc.apply('u1', empty()); // refunded: gone from the snapshot
    expect(wallet.getBalance('u1').balance).toBe(0);
    expect(wallet.chipDebt('u1')).toBe(10_000);
    expect(wallet.hasKey('refund:a1')).toBe(true);
    expect(svc.refundsOf('u1')).toEqual([expect.objectContaining({ chips: 15_000, debited: 5_000, debt: 10_000 })]);
    svc.apply('u1', empty());
    expect(svc.refundsOf('u1')).toHaveLength(1);
    // The same transaction coming back never re-credits.
    svc.apply('u1', { ...empty(), non_subscriptions: { chips_medium: [t('a1')] } });
    expect(wallet.getBalance('u1').balance).toBe(0);
    expect(events).toEqual(['GRANTED', 'REFUNDED']);
    expect(svc.history('u1')[0]).toMatchObject({ status: 'REFUNDED', transactionId: '****', store: 'APP_STORE' });
  });

  it('reverses by store transaction id from a REFUND webhook', () => {
    svc.apply('u1', { ...empty(), non_subscriptions: { chips_small: [t('longtransaction1')] } });
    expect(svc.refundTransaction('u1', 'store-longtransaction1')).toMatchObject({ chips: 5_000, debited: 5_000, debt: 0 });
    expect(svc.refundTransaction('u1', 'store-longtransaction1')).toBeNull();
    expect(svc.history('u1')[0].transactionId).toBe('long…ion1');
  });

  it('emits VIP start/end and exposes subscription details', () => {
    const changes: boolean[] = [];
    svc.vipChanges.subscribe((c) => changes.push(c.active));
    const now = Date.parse('2026-11-30T00:00:00Z');
    const sub = {
      expires_date: '2026-12-30T00:00:00Z',
      purchase_date: '2026-11-30T00:00:00Z',
      store: 'play_store',
      is_sandbox: false,
      unsubscribe_detected_at: '2026-12-01T00:00:00Z',
      billing_issues_detected_at: null,
    };
    svc.apply('u1', { ...empty(), subscriptions: { 'monthly:base': sub }, management_url: 'https://play.google.com/store/account/subscriptions' }, now);
    expect(svc.subscriptionDetails('u1', now)).toMatchObject({ periodType: 'MONTHLY', store: 'PLAY_STORE', willRenew: false, billingIssue: false, managementUrl: expect.stringContaining('play.google') });
    svc.apply('u1', empty(), now); // expired / revoked
    expect(svc.vipStatus('u1').active).toBe(false);
    expect(changes).toEqual([true, false]);
  });
});
