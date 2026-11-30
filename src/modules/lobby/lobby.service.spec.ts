import { makeWorld, type World } from '../progression/test-world.fixture.js';
import { PresenceService } from '../tables/presence.service.js';
import { LobbyService } from './lobby.service.js';
import { NewsService } from './news.service.js';

describe('Lobby home, news and table details', () => {
  let w: World;
  let news: NewsService;
  let lobby: LobbyService;
  let presence: PresenceService;
  beforeEach(() => {
    vi.useFakeTimers();
    w = makeWorld();
    w.tables.onModuleInit();
    presence = new PresenceService(w.tables);
    news = new NewsService(w.tables, presence);
    lobby = new LobbyService(w.tables, w.wallet, w.purchases, w.progression, w.rewards, w.liveops, news, w.users);
  });
  afterEach(() => {
    w.tables.onModuleDestroy();
    vi.useRealTimers();
  });

  it('news: seeded, pinned first, paginated, per-user read state, admin publish pushes news:new', () => {
    const a = w.user('alice');
    const page = news.list(a.id, 2);
    expect(page.items[0].pinned).toBe(true);
    expect(page.items).toHaveLength(2);
    expect(page.unreadCount).toBe(4);
    expect(news.list(a.id, 2, page.nextCursor!).items).toHaveLength(2);
    expect(news.markRead(a.id, page.items[0].id)).toEqual({ unreadCount: 3 });
    expect(news.get(a.id, page.items[0].id).read).toBe(true);
    presence.connect(a, 's1');
    const n = news.create({ title: 'Server update', body: 'Faster tables', category: 'UPDATE' });
    expect(w.notes.some((x) => x.type === 'news:new' && x.userId === a.id && x.payload.item.id === n.id)).toBe(true);
    news.update(n.id, { expiresAt: Date.now() - 1 });
    expect(() => news.get(a.id, n.id)).toThrow('not found');
  });

  it('home: balance, level, streak, featured (staff picks), recommended, tiers, news', () => {
    const a = w.user('alice');
    w.wallet.apply({ userId: a.id, amount: 10_000, type: 'WELCOME_BONUS', reference: 'w', idempotencyKey: 'w' });
    const h = lobby.home(a);
    expect(h.balance.balance).toBe(10_000);
    expect(h.level).toMatchObject({ level: 1, xp: 0 });
    expect(h.dailyReward).toMatchObject({ available: true, streakDay: 1, amount: 1_000 });
    expect(h.featuredTables.length).toBeLessThanOrEqual(5);
    expect(h.featuredTables[0].staffPick).toBe(true);
    expect(h.recommendedTables.every((t) => t.minBuyIn <= 10_000)).toBe(true);
    expect(h.recommendedTables[0].minBuyIn * 3).toBeLessThanOrEqual(10_000);
    expect(h.stakeTiers.map((t) => [t.tier, t.affordable])).toEqual([
      ['micro', true],
      ['low', true],
      ['mid', true], // Teal Heads-Up: 4,000 minimum
      ['high', false],
    ]);
    expect(h.news).toHaveLength(3);
    expect(h.unreadNewsCount).toBe(4);
    expect(h.canAffordCheapestTable).toBe(true);
  });

  it('table details: seats with level, last-30-min stats, join/watch flags', () => {
    const a = w.user('alice');
    const b = w.user('bob');
    w.wallet.apply({ userId: b.id, amount: 300, type: 'WELCOME_BONUS', reference: 'w', idempotencyKey: 'wb' });
    const host = w.tables.createPrivate(a, { name: 'Room', smallBlind: 10, maxSeats: 6, pin: '9999' });
    const t = w.tables.get(host.tableId);
    w.wallet.apply({ userId: a.id, amount: 5_000, type: 'WELCOME_BONUS', reference: 'w', idempotencyKey: 'wa' });
    t.join({ userId: a.id, username: 'alice', avatar: 'ace' }, 400, 'r');
    const d = lobby.details(b, t);
    expect(d.players[0]).toMatchObject({ username: 'alice', level: 1, stack: 400 });
    expect(d).toMatchObject({ requiresPin: true, canJoin: true, joinBlockedReason: 'PIN_REQUIRED', canWatch: true, spectators: 0 });
    expect(d.recent).toEqual({ hands: 0, avgPot: 0, handsPerHour: 0, playersPerFlopPct: 0 });
    w.tables.grantAccess(t.id, b.id);
    expect(lobby.details(b, t)).toMatchObject({ canJoin: false, joinBlockedReason: 'INSUFFICIENT_CHIPS', affordability: { shortfall: 100 } });
    expect(lobby.details(a, t).table.roomCode).toMatch(/^[A-Z2-9]{6}$/);
  });
});
