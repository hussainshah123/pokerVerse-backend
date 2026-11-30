import { makeWorld, playHand, type World } from '../progression/test-world.fixture.js';
import { periodKey, SNAPSHOT_TTL_MS } from './leaderboards.service.js';

describe('LeaderboardsService', () => {
  let w: World;
  let now: number;
  beforeEach(() => {
    w = makeWorld();
    now = Date.now();
    w.boards.clock = () => now;
  });

  it('ranks net chips won at cash/private tables, never practice or tournament', () => {
    const [a, b, c] = [w.user('alice'), w.user('bob'), w.user('carol')];
    playHand(w, { players: [{ userId: a.id, delta: 900 }, { userId: b.id, delta: -900 }] });
    playHand(w, { kind: 'PRIVATE', players: [{ userId: c.id, delta: 300 }, { userId: b.id, delta: -300 }] });
    playHand(w, { kind: 'PRACTICE', players: [{ userId: b.id, delta: 50_000 }, { userId: 'bot:1', delta: -50_000, isBot: true }] });
    playHand(w, { kind: 'TOURNAMENT', players: [{ userId: b.id, delta: 5_000 }, { userId: c.id, delta: -5_000 }] });
    const r = w.boards.get('CHIPS_WON', 'DAILY', b.id);
    expect(r.entries.map((e) => [e.username, e.value])).toEqual([
      ['alice', 900],
      ['carol', 300],
      ['bob', -1_200],
    ]);
    expect(r.me).toMatchObject({ rank: 3, value: -1_200 });
    expect(r.periodKey).toBe(periodKey('DAILY', now));
    // Hands won counts tournaments but not practice.
    const h = w.boards.get('HANDS_WON', 'ALL_TIME', b.id);
    expect(h.entries.find((e) => e.userId === b.id)?.value).toBe(1);
  });

  it('caches snapshots for 60 s', () => {
    const [a, b] = [w.user('alice'), w.user('bob')];
    playHand(w, { players: [{ userId: a.id, delta: 100 }, { userId: b.id, delta: -100 }] });
    const first = w.boards.get('CHIPS_WON', 'WEEKLY', a.id);
    playHand(w, { players: [{ userId: a.id, delta: 100 }, { userId: b.id, delta: -100 }] });
    expect(w.boards.get('CHIPS_WON', 'WEEKLY', a.id).entries[0].value).toBe(100);
    now += SNAPSHOT_TTL_MS;
    const later = w.boards.get('CHIPS_WON', 'WEEKLY', a.id);
    expect(later.entries[0].value).toBe(200);
    expect(later.generatedAt).toBeGreaterThan(first.generatedAt);
  });

  it('respects the showInLeaderboards privacy hook and ranks levels', () => {
    const [a, b] = [w.user('alice'), w.user('bob')];
    playHand(w, { players: [{ userId: a.id, delta: 100 }, { userId: b.id, delta: -100 }] });
    w.progression.addXp(b.id, 1_000, 'HAND');
    w.privacy.setShowInLeaderboards((id) => id !== a.id);
    const r = w.boards.get('CHIPS_WON', 'DAILY', a.id);
    expect(r.entries.map((e) => e.userId)).toEqual([b.id]);
    expect(r.me).toBeNull();
    const lv = w.boards.get('LEVEL', 'ALL_TIME', b.id);
    expect(lv.entries[0]).toMatchObject({ userId: b.id, rank: 1 });
    expect(lv.entries[0].value).toBeGreaterThan(1);
  });
});
