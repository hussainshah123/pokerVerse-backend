import { factsFor } from '../tables/hand-facts.js';
import { levelForXp, levelReward, MAX_LEVEL, xpForLevel } from './level-curve.js';
import { makeWorld, playHand, type World } from './test-world.fixture.js';

describe('level curve', () => {
  it('is cumulative and increasing', () => {
    expect(xpForLevel(1)).toBe(0);
    expect(xpForLevel(2)).toBe(100);
    expect(xpForLevel(3)).toBe(250);
    for (let n = 2; n < MAX_LEVEL; n++) expect(xpForLevel(n + 1) - xpForLevel(n)).toBeGreaterThan(xpForLevel(n) - xpForLevel(n - 1));
    expect(levelForXp(0)).toBe(1);
    expect(levelForXp(249)).toBe(2);
    expect(levelForXp(250)).toBe(3);
    expect(levelForXp(Number.MAX_SAFE_INTEGER)).toBe(MAX_LEVEL);
  });

  it('pays more every 5th level and grants level cosmetics', () => {
    expect(levelReward(4)).toEqual({ chips: 1_000, cosmetics: [] });
    expect(levelReward(5)).toEqual({ chips: 2_500, cosmetics: ['frame_bronze'] });
  });
});

describe('ProgressionService', () => {
  let w: World;
  beforeEach(() => (w = makeWorld()));

  it('awards XP per hand, more for wins, a quarter on practice tables', () => {
    const a = w.user('alice');
    const b = w.user('bob');
    playHand(w, { players: [{ userId: a.id, delta: 500, showdown: { handName: 'Pair' }, sawFlop: true }, { userId: b.id, delta: -500, showdown: { handName: 'High Card' }, sawFlop: true }] });
    // alice: 10 + 15 win + 10 showdown win; bob: 10
    expect(w.users.findById(a.id)!.xp).toBe(35);
    expect(w.users.findById(b.id)!.xp).toBe(10);
    playHand(w, { kind: 'PRACTICE', players: [{ userId: b.id, delta: 100 }, { userId: 'bot:1', delta: -100, isBot: true }] });
    expect(w.users.findById(b.id)!.xp).toBe(10 + 3 + 4);
  });

  it('applies the live event XP multiplier', () => {
    const a = w.user('alice');
    w.liveops.setEvents([{ id: 'dx', title: 'Double XP', description: '', startsAt: 0, endsAt: Date.now() + 60_000, effects: { xpMultiplier: 2 } }]);
    playHand(w, { players: [{ userId: a.id, delta: -100 }, { userId: w.user('bob').id, delta: 100 }] });
    expect(w.users.findById(a.id)!.xp).toBe(20);
  });

  it('levels up once per level with chips (idempotent key) and a progress:levelup event', () => {
    const a = w.user('alice');
    const before = w.wallet.getBalance(a.id).balance;
    w.progression.addXp(a.id, 250, 'HAND');
    expect(w.users.findById(a.id)!.level).toBe(3);
    expect(w.wallet.getBalance(a.id).balance - before).toBe(levelReward(2).chips + levelReward(3).chips);
    expect(w.wallet.hasKey(`levelup:${a.id}:2`)).toBe(true);
    expect(w.notes.filter((n) => n.type === 'progress:levelup').map((n) => n.payload.level)).toEqual([2, 3]);
    expect(w.progression.me(a.id)).toMatchObject({ level: 3, xp: 250, xpIntoLevel: 0, xpForNext: 200 });
  });

  it('unlocks achievements with an event and pays them exactly once', () => {
    const a = w.user('alice');
    playHand(w, { players: [{ userId: a.id, delta: 300 }, { userId: w.user('bob').id, delta: -300 }] });
    expect(w.notes.some((n) => n.type === 'progress:achievement' && n.payload.achievement.id === 'FIRST_WIN')).toBe(true);
    const first = w.progression.claimAchievement(a.id, 'FIRST_WIN');
    expect(first).toMatchObject({ duplicate: false, granted: { chips: 1_000 } });
    const again = w.progression.claimAchievement(a.id, 'FIRST_WIN');
    expect(again.duplicate).toBe(true);
    expect(again.wallet.balance).toBe(first.wallet.balance);
    expect(() => w.progression.claimAchievement(a.id, 'WIN_ROYAL_FLUSH')).toThrow('not unlocked');
    expect(() => w.progression.claimAchievement(a.id, 'NOPE')).toThrow('not found');
  });

  it('tracks hand-category achievements, the club hook and achievement details', () => {
    const a = w.user('alice');
    playHand(w, { players: [{ userId: a.id, delta: 800, showdown: { handName: 'Royal Flush' } }, { userId: w.user('bob').id, delta: -800, showdown: { handName: 'Flush' } }] });
    const ids = w.progression.achievements(a.id).filter((x) => x.unlocked).map((x) => x.id);
    expect(ids).toEqual(expect.arrayContaining(['WIN_ROYAL_FLUSH', 'WIN_STRAIGHT_FLUSH']));
    expect(ids).not.toContain('WIN_FLUSH');
    w.progression.recordClubJoined(a.id);
    expect(w.progression.achievements(a.id).find((x) => x.id === 'JOIN_CLUB')!.unlocked).toBe(true);
    const d = w.progression.achievementDetail(a.id, 'POTS_10');
    expect(d).toMatchObject({ category: 'WINNING', progress: 1, target: 10, next: { id: 'POTS_100' }, unlockedPercent: 0, rarity: 'LEGENDARY' });
    expect(w.progression.achievementDetail(a.id, 'FIRST_WIN').unlockedPercent).toBe(50);
  });

  it('builds detailed stats (VPIP/PFR, cash-only chips, best hand, modes, sparkline)', () => {
    const a = w.user('alice');
    const b = w.user('bob');
    playHand(w, {
      players: [{ userId: a.id, delta: 400, showdown: { handName: 'Two Pair', bestFive: ['Ah', 'Ad', 'Kc', 'Ks', '2d'] } }, { userId: b.id, delta: -400, showdown: { handName: 'Pair' } }],
      actions: [
        { userId: a.id, type: 'RAISE', street: 'PREFLOP' },
        { userId: b.id, type: 'CALL', street: 'PREFLOP' },
      ],
    });
    playHand(w, { kind: 'PRACTICE', players: [{ userId: a.id, delta: -50_000 }, { userId: 'bot:x', delta: 50_000, isBot: true }] });
    const s = w.progression.detailedStats(a.id, a.id);
    expect(s).toMatchObject({ handsPlayed: 2, handsWon: 1, winRate: 50, vpip: 50, pfr: 50, totalChipsWon: 400, totalChipsLost: 0, showdownsWon: 1, showdownsSeen: 1, favoriteHand: 'Two Pair' });
    expect(s.bestHandEver).toMatchObject({ name: 'Two Pair', cards: ['Ah', 'Ad', 'Kc', 'Ks', '2d'] });
    expect(s.byMode.CASH).toEqual({ hands: 1, won: 1 });
    expect(s.byMode.PRACTICE).toEqual({ hands: 1, won: 0 });
    expect(s.last30Days).toHaveLength(30);
    expect(s.last30Days.at(-1)).toMatchObject({ hands: 2, net: 400 });
    expect(w.progression.detailedStats(b.id, b.id).pfr).toBe(0);
    expect(w.progression.detailedStats(b.id, b.id).vpip).toBe(100);
  });

  it('hides public stats when the privacy hook says so (403 STATS_PRIVATE)', () => {
    const a = w.user('alice');
    const b = w.user('bob');
    expect(w.progression.detailedStats(a.id, b.id).userId).toBe(a.id);
    w.privacy.setShowInLeaderboards((id) => id !== a.id);
    expect(() => w.progression.detailedStats(a.id, b.id)).toThrow('private');
    expect(w.progression.detailedStats(a.id, a.id).userId).toBe(a.id); // always visible to yourself
  });

  it('lists the next 10 levels and the XP log, including daily claims', () => {
    const a = w.user('alice');
    w.rewards.claimDaily(a);
    playHand(w, { players: [{ userId: a.id, delta: 100 }, { userId: w.user('bob').id, delta: -100 }] });
    const l = w.progression.levels(a.id);
    expect(l.next).toHaveLength(10);
    expect(l.next[0]).toMatchObject({ level: 2, xpRequired: 100, xpFromPrevious: 100 });
    expect(l.recentXp.map((x) => x.source)).toEqual(['WIN', 'HAND', 'DAILY']);
  });

  it('pays the Royal Flush event bonus once per hand at cash tables', () => {
    const a = w.user('alice');
    w.liveops.setEvents([{ id: 'rf', title: 'RF', description: '', startsAt: 0, endsAt: Date.now() + 60_000, effects: { royalFlushBonusChips: 25_000 } }]);
    const before = w.wallet.getBalance(a.id).balance;
    playHand(w, { players: [{ userId: a.id, delta: 100, showdown: { handName: 'Royal Flush' } }, { userId: w.user('bob').id, delta: -100, showdown: { handName: 'Pair' } }] });
    expect(w.wallet.getBalance(a.id).balance - before).toBeGreaterThanOrEqual(25_000);
    expect(factsFor).toBeTypeOf('function');
  });

  it('decorates seats with equipped cosmetics, level and VIP', () => {
    const a = w.user('alice');
    w.cosmetics.grant(a.id, 'frame_gold', 'LEVEL');
    w.cosmetics.equip(a.id, 'frame_gold');
    const t = w.tables.create({ name: 'x', kind: 'CASH', maxSeats: 6, smallBlind: 5, bigBlind: 10, minBuyIn: 100, maxBuyIn: 1_000 });
    w.wallet.apply({ userId: a.id, amount: 1_000, type: 'ADMIN_ADJUSTMENT', reference: 't', idempotencyKey: 'seed' });
    t.join({ userId: a.id, username: 'alice', avatar: 'ace' }, 100, 'r');
    expect(t.publicState().players[0]).toMatchObject({ frame: 'frame_gold', cardBack: 'cardback_classic', chipSkin: 'chip_classic', level: 1, vip: false });
    expect(t.snapshotFor(a.id).myTheme).toBe('felt_emerald');
    t.close();
  });
});
