import { makeVip, makeWorld, type World } from './test-world.fixture.js';
import { SEASON_EPOCH, SEASON_LENGTH_MS, SEASON_XP_PER_TIER, seasonAt, tierReward } from './season.service.js';

describe('SeasonService', () => {
  let w: World;
  beforeEach(() => (w = makeWorld()));

  it('always has exactly one active season', () => {
    const s = seasonAt(Date.UTC(2026, 10, 30));
    expect(s.startsAt).toBeLessThanOrEqual(Date.UTC(2026, 10, 30));
    expect(s.endsAt).toBeGreaterThan(Date.UTC(2026, 10, 30));
    expect(seasonAt(SEASON_EPOCH + SEASON_LENGTH_MS).id).toBe('S2');
  });

  it('reaches tiers from season XP and claims free rewards once', () => {
    const a = w.user('alice');
    w.season.addXp(a.id, SEASON_XP_PER_TIER * 2 + 10);
    const v = w.season.view(a.id);
    expect(v.tier).toBe(2);
    expect(v.tiers).toHaveLength(30);
    expect(v.tiers[0].free.claimable).toBe(true);
    expect(v.tiers[2].free.claimable).toBe(false);
    expect(w.notes.filter((n) => n.type === 'season:tier')).toHaveLength(2);
    const r = w.season.claim(a.id, 1, 'FREE');
    expect(r).toMatchObject({ duplicate: false, granted: tierReward(1, 'FREE') });
    expect(w.season.claim(a.id, 1, 'FREE').duplicate).toBe(true);
    expect(() => w.season.claim(a.id, 3, 'FREE')).toThrow('not reached');
  });

  it('premium track needs active VIP', () => {
    const a = w.user('alice');
    w.season.addXp(a.id, SEASON_XP_PER_TIER * 5);
    expect(() => w.season.claim(a.id, 5, 'PREMIUM')).toThrow('VIP');
    makeVip(w, a.id);
    const r = w.season.claim(a.id, 5, 'PREMIUM');
    expect(r.granted.cosmetics).toEqual(['felt_season_neon']);
    expect(w.cosmetics.owns(a.id, 'felt_season_neon')).toBe(true);
    expect(w.season.view(a.id).premiumUnlocked).toBe(true);
  });
});
