import { makeWorld, playHand } from '../progression/test-world.fixture.js';
import { RING_SIZE, sanitizeProps } from './analytics.service.js';

describe('AnalyticsService', () => {
  it('drops PII-looking properties', () => {
    expect(
      sanitizeProps({ screen: 'lobby', email: 'a@b.co', note: 'mail me at a@b.co', phone_number: '123', userName: 'x', count: 3, ok: true, nested: { a: 1 }, 'Bad-Key': 1 }),
    ).toEqual({ screen: 'lobby', count: 3, ok: true });
    expect(sanitizeProps({ call: '+1 (555) 010-0199' })).toEqual({});
  });

  it('records funnel events server-side with hashed user ids and aggregates per day', () => {
    const w = makeWorld();
    const a = w.user('alice');
    w.wallet.apply({ userId: a.id, amount: 10_000, type: 'WELCOME_BONUS', reference: 'w', idempotencyKey: `welcome:${a.id}` });
    w.wallet.apply({ userId: a.id, amount: 5_000, type: 'PURCHASE', reference: 'p', idempotencyKey: 'rc:1' });
    playHand(w, { players: [{ userId: a.id, delta: 10 }, { userId: w.user('bob').id, delta: -10 }] });
    playHand(w, { players: [{ userId: a.id, delta: 10 }, { userId: w.user('carl').id, delta: -10 }] });
    w.analytics.ingest(a.id, [
      { name: 'screen_view', props: { screen: 'lobby' } },
      { name: 'screen_view', ts: Date.now() + 86_400_000 },
    ]);
    const today = w.analytics.summary(1).days[0].events;
    expect(today.signup).toEqual({ count: 1, uniqueUsers: 1 });
    expect(today.purchase.count).toBe(1);
    expect(today.first_hand.count).toBe(3); // alice, bob, carl: once each
    expect(today.screen_view).toEqual({ count: 2, uniqueUsers: 1 });
    const stored = JSON.stringify(w.analytics.recent(50));
    expect(stored).not.toContain(a.id);
    expect(stored).not.toContain('alice');
    expect(RING_SIZE).toBe(10_000);
  });
});
