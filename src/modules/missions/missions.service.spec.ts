import { makeVip, makeWorld, playHand, type World } from '../progression/test-world.fixture.js';
import { DAILY_POOL, dailyEnd, dailyKey, rotate, weeklyEnd, weeklyKey } from './missions.catalog.js';

describe('mission rotation and periods', () => {
  it('is deterministic per user and period, and differs between periods', () => {
    const a = rotate(DAILY_POOL, 'u1', 'D2026-11-30', 4).map((m) => m.id);
    expect(rotate(DAILY_POOL, 'u1', 'D2026-11-30', 4).map((m) => m.id)).toEqual(a);
    expect(new Set(a).size).toBe(4);
    const days = new Set(Array.from({ length: 10 }, (_, i) => rotate(DAILY_POOL, 'u1', `D2026-12-${10 + i}`, 3).map((m) => m.id).join()));
    expect(days.size).toBeGreaterThan(1);
  });

  it('uses UTC days and ISO weeks', () => {
    const t = Date.UTC(2026, 10, 30, 15); // Monday 2026-11-30
    expect(dailyKey(t)).toBe('D2026-11-30');
    expect(weeklyKey(t)).toBe('W2026-49');
    expect(weeklyKey(Date.UTC(2027, 0, 1))).toBe('W2026-53');
    expect(dailyEnd(t)).toBe(Date.UTC(2026, 11, 1));
    expect(weeklyEnd(t)).toBe(Date.UTC(2026, 11, 7));
    expect(weeklyEnd(Date.UTC(2026, 11, 6, 23))).toBe(Date.UTC(2026, 11, 7));
  });
});

describe('MissionsService', () => {
  let w: World;
  beforeEach(() => (w = makeWorld()));

  it('shows 3 daily + 3 weekly, and a 4th daily to VIPs', () => {
    const a = w.user('alice');
    const m = w.missions.list(a.id);
    expect(m.daily).toHaveLength(3);
    expect(m.weekly).toHaveLength(3);
    makeVip(w, a.id);
    const v = w.missions.list(a.id);
    expect(v.daily).toHaveLength(4);
    expect(v.daily[3].vipOnly).toBe(true);
    expect(v.vip).toBe(true);
  });

  it('progresses from hands, notifies on completion and pays once', () => {
    const a = w.user('alice');
    const b = w.user('bob');
    const target = w.missions.list(a.id).daily[0];
    // Every daily template can be completed by an all-in showdown win with a flush in a big pot at a cash table.
    for (let i = 0; i < 10; i++) {
      playHand(w, {
        players: [
          { userId: a.id, delta: 5_000, sawFlop: true, allIn: true, showdown: { handName: 'Flush' } },
          { userId: b.id, delta: -5_000, sawFlop: true, showdown: { handName: 'Pair' } },
        ],
      });
    }
    const done = w.missions.list(a.id).daily.find((m) => m.instanceId === target.instanceId)!;
    expect(done).toMatchObject({ completed: true, progress: target.target, claimed: false });
    expect(w.notes.some((n) => n.type === 'mission:completed' && n.payload.mission.instanceId === target.instanceId)).toBe(true);
    const before = w.season.view(a.id).xp;
    const r = w.missions.claim(a.id, target.instanceId);
    expect(r.duplicate).toBe(false);
    expect(r.granted.chips).toBe(target.reward.chips);
    expect(w.wallet.hasKey(`mission:${a.id}:${target.instanceId}`)).toBe(true);
    expect(w.season.view(a.id).xp - before).toBe(target.seasonXp);
    expect(w.missions.claim(a.id, target.instanceId).duplicate).toBe(true);
    expect(w.missions.list(a.id).daily.find((m) => m.instanceId === target.instanceId)!.claimed).toBe(true);
    expect(w.analytics.summary(1).days[0].events.mission_claim.count).toBe(1);
  });

  it('rejects incomplete, expired and VIP-only claims', () => {
    const a = w.user('alice');
    const m = w.missions.list(a.id);
    expect(() => w.missions.claim(a.id, m.daily[0].instanceId)).toThrow('not completed');
    expect(() => w.missions.claim(a.id, 'D2020-01-01:PLAY_HANDS')).toThrow('not found');
    makeVip(w, a.id);
    const vipId = w.missions.list(a.id).daily[3].instanceId;
    w.purchases.apply(a.id, { non_subscriptions: {}, subscriptions: {}, entitlements: {} });
    expect(() => w.missions.claim(a.id, vipId)).toThrow('VIP');
  });

  it('resets progress at the UTC day boundary', () => {
    const a = w.user('alice');
    const day1 = Date.UTC(2026, 10, 30, 12);
    w.missions.clock = () => day1;
    const playHands = w.missions.list(a.id).daily.find((m) => m.templateId === 'PLAY_HANDS');
    playHand(w, { at: day1, players: [{ userId: a.id, delta: 10 }, { userId: w.user('bob').id, delta: -10 }] });
    const anyProgress = (now: number) => {
      w.missions.clock = () => now;
      return w.missions.list(a.id).daily.reduce((s, m) => s + m.progress, 0);
    };
    if (playHands) expect(anyProgress(day1)).toBeGreaterThan(0);
    expect(anyProgress(day1 + 24 * 3_600_000)).toBe(0);
  });

  it('applies the mission chip multiplier from live events', () => {
    const a = w.user('alice');
    const base = w.missions.list(a.id).daily[0].reward.chips;
    w.liveops.setEvents([{ id: 'boost', title: 'Boost', description: '', startsAt: 0, endsAt: Date.now() + 60_000, effects: { missionChipMultiplier: 1.5 } }]);
    expect(w.missions.list(a.id).daily[0].reward.chips).toBe(Math.floor(base * 1.5));
  });
});
