import { makeWorld, playHand, type World } from '../progression/test-world.fixture.js';
import type { User } from '../users/users.repository.js';
import { payoutPercents, prizeAmounts, SCHEDULE, seatingPlan } from './tournament.config.js';
import { TournamentsService, type Tournament } from './tournaments.service.js';

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('tournament config', () => {
  it('pays by entrant count and always distributes the whole pool', () => {
    expect(payoutPercents(6)).toEqual([65, 35]);
    expect(payoutPercents(18)).toEqual([50, 30, 20]);
    const big = payoutPercents(54);
    expect(big).toHaveLength(8);
    expect(Math.round(big.reduce((a, b) => a + b, 0))).toBe(100);
    for (let i = 1; i < big.length; i++) expect(big[i]).toBeLessThanOrEqual(big[i - 1]);
    for (const n of [2, 7, 33, 120]) expect(prizeAmounts(12_345, n).reduce((a, b) => a + b, 0)).toBe(12_345);
  });

  it('seats players into near-equal tables', () => {
    expect(seatingPlan(Array.from({ length: 20 }, (_, i) => i), 9).map((t) => t.length)).toEqual([7, 7, 6]);
    expect(seatingPlan([1, 2, 3], 6).map((t) => t.length)).toEqual([3]);
  });
});

describe('TournamentsService', () => {
  let w: World;
  let svc: TournamentsService;
  let now: number;
  let seed: number;
  const players = (n: number, chips = 50_000): User[] =>
    Array.from({ length: n }, (_, i) => {
      const u = w.user(`p${i}_${Math.random().toString(36).slice(2, 6)}`);
      w.wallet.apply({ userId: u.id, amount: chips, type: 'WELCOME_BONUS', reference: 'w', idempotencyKey: `w:${u.id}` });
      return u;
    });

  beforeEach(() => {
    vi.useFakeTimers();
    w = makeWorld();
    svc = new TournamentsService(w.tables, w.wallet, w.users, w.progression);
    svc.autoSchedule = false;
    now = Date.UTC(2026, 10, 30, 12);
    svc.clock = () => now;
    seed = 1;
    svc.random = () => ((seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647);
    svc.onModuleInit();
  });
  afterEach(() => vi.useRealTimers());

  const mtt = (n: number, maxPlayers = 54): { t: Tournament; users: User[] } => {
    const t = svc.createScheduled({ ...SCHEDULE[1], maxPlayers, lateRegLevels: 0 }, now + 60_000, now);
    const users = players(n);
    for (const u of users) svc.register(u, t.id);
    now += 60_000;
    svc.tick(now);
    return { t, users };
  };

  it('Sit & Go: entry via wallet (idempotent), unregister refunds, starts when full', () => {
    const t = svc.createSitAndGo('sng-1k');
    const us = players(6, 5_000);
    svc.register(us[0], t.id);
    expect(w.wallet.getBalance(us[0].id).balance).toBe(4_000);
    expect(() => svc.register(us[0], t.id)).toThrow('Already registered');
    svc.unregister(us[0], t.id);
    expect(w.wallet.getBalance(us[0].id).balance).toBe(5_000);
    for (const u of us) svc.register(u, t.id);
    expect(t.status).toBe('RUNNING');
    expect(t.tables.size).toBe(1);
    const table = w.tables.get([...t.tables][0]);
    expect(table.publicState().players.map((p) => p.stack)).toEqual(Array(6).fill(1_500));
    expect(w.notes.filter((n) => n.type === 'tournament:seat')).toHaveLength(6);
    expect(svc.view(t, us[0].id)).toMatchObject({ registeredByMe: true, prizePool: 6_000, payoutPercents: [65, 35] });
  });

  it('rejects registration without chips with INSUFFICIENT_CHIPS', () => {
    const t = svc.createSitAndGo('sng-10k');
    const [poor] = players(1, 500);
    try {
      svc.register(poor, t.id);
    } catch (e) {
      expect((e as { getResponse(): unknown }).getResponse()).toMatchObject({ code: 'INSUFFICIENT_CHIPS' });
    }
    expect.assertions(1);
  });

  it('cancels and refunds when fewer than the minimum show up', () => {
    const t = svc.createScheduled(SCHEDULE[1], now + 60_000, now);
    const [a, b] = players(2);
    svc.register(a, t.id);
    svc.register(b, t.id);
    now += 60_000;
    svc.tick(now);
    expect(t.status).toBe('CANCELLED');
    expect(w.wallet.getBalance(a.id).balance).toBe(50_000);
    expect(w.notes.some((n) => n.type === 'tournament:cancelled' && n.userId === a.id)).toBe(true);
  });

  it('seats a multi-table field randomly but evenly, and moves blinds on time on every table', () => {
    const { t } = mtt(20);
    expect(t.status).toBe('RUNNING');
    const sizes = [...t.tables].map((id) => w.tables.get(id).seatedCount()).sort((a, b) => a - b);
    expect(sizes).toEqual([6, 7, 7]);
    now = t.levelEndsAt!;
    svc.tick(now);
    expect(t.levelIdx).toBe(1);
    for (const id of t.tables) expect(w.tables.get(id).config.bigBlind).toBe(t.structure[1].bigBlind);
    expect(w.notes.filter((n) => n.type === 'tournament:level').length).toBeGreaterThanOrEqual(40);
  });

  it('orders same-hand busts by starting stack and pays places in the money', () => {
    const { t, users } = mtt(4);
    const tableId = [...t.tables][0];
    const [a, b, c] = users;
    playHand(w, {
      tableId,
      kind: 'TOURNAMENT',
      players: [
        { userId: a.id, delta: -500, startStack: 500 },
        { userId: b.id, delta: -1_500, startStack: 1_500 },
        { userId: c.id, delta: 2_000, startStack: 2_000 },
      ],
    });
    const places = Object.fromEntries(t.placements.map((p) => [p.userId, p.place]));
    expect(places[b.id]).toBe(3); // bigger starting stack finishes higher
    expect(places[a.id]).toBe(4);
    expect(w.notes.some((n) => n.type === 'tournament:eliminated' && n.payload.userId === a.id)).toBe(true);
    expect(w.progression.detailedStats(b.id, b.id).tournaments).toEqual({ played: 1, won: 0, top3: 1 });
  });

  it('balances tables, breaks them and merges into a final table', async () => {
    const { t, users } = mtt(20);
    const byTable = (id: string) => w.tables.get(id).seatedUserIds();
    const [first] = [...t.tables].sort((x, y) => byTable(x).length - byTable(y).length);
    // Four forfeits at the smallest table: 16 players fit on two tables -> it breaks.
    for (const u of byTable(first).slice(0, 4)) w.tables.get(first).leave(u);
    await flush();
    expect(t.tables.size).toBe(2);
    const sizes = [...t.tables].map((id) => byTable(id).length);
    expect(Math.abs(sizes[0] - sizes[1])).toBeLessThanOrEqual(1);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(16);
    expect(w.notes.some((n) => n.type === 'tournament:seat' && n.payload.reason === 'TABLE_BROKEN')).toBe(true);
    // Down to 9: final table.
    const alive = users.filter((u) => t.entrants.get(u.id)!.status === 'PLAYING');
    for (const u of alive.slice(0, 7)) {
      const e = t.entrants.get(u.id)!;
      w.tables.get(e.tableId!).leave(u.id);
      await flush();
    }
    expect(t.tables.size).toBe(1);
    expect(t.status).toBe('FINAL_TABLE');
    expect(svc.standings(t.id)).toMatchObject({ playersRemaining: 9, totalEntrants: 20, averageStack: 2_000 });
  });

  it('finishes, pays the winner with tourney:<id>:<user> and stores results', async () => {
    const t = svc.createSitAndGo('sng-1k');
    const us = players(6);
    for (const u of us) svc.register(u, t.id);
    const table = w.tables.get([...t.tables][0]);
    for (const u of us.slice(0, 5)) {
      table.leave(u.id);
      await flush();
    }
    expect(t.status).toBe('COMPLETED');
    const res = svc.results(t.id);
    expect(res.placements.map((p) => p.prize)).toEqual([3_900, 2_100, 0, 0, 0, 0]);
    expect(w.wallet.hasKey(`tourney:${t.id}:${us[5].id}`)).toBe(true);
    // Prize + the level-up chips the tournament XP earned.
    expect(w.wallet.getBalance(us[5].id).balance).toBe(50_000 - 1_000 + 3_900 + 500);
    expect(w.tables.find(table.id)).toBeUndefined();
    expect(w.notes.some((n) => n.type === 'tournament:finished')).toBe(true);
  });

  it('publishes lifecycle events for notifications', () => {
    const events: string[] = [];
    svc.events.subscribe((e) => events.push(e.type));
    const t = svc.createScheduled({ ...SCHEDULE[1], minPlayers: 2 }, now + 10 * 60_000, now - 60 * 60_000);
    t.status = 'UPCOMING';
    svc.tick(now);
    const us = players(2);
    for (const u of us) svc.register(u, t.id);
    now += 6 * 60_000;
    svc.tick(now);
    now += 4 * 60_000;
    svc.tick(now);
    expect(events.slice(0, 4)).toEqual(['REGISTRATION_OPEN', 'STARTING_SOON', 'SEATED', 'SEATED']);
    expect(events).toContain('STARTED');
  });
});
