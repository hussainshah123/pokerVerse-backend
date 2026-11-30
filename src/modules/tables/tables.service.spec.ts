import { UsersRepository } from '../users/users.repository.js';
import { WalletService } from '../wallet/wallet.service.js';
import { stakeBand } from './stakes.js';
import { INVITE_LINK_TTL_MS, TablesService } from './tables.service.js';

describe('TablesService matchmaking, access and replays', () => {
  let wallet: WalletService;
  let users: UsersRepository;
  let tables: TablesService;
  const mk = (name: string, chips = 10_000) => {
    const u = users.create({ email: null, username: name, passwordHash: null, isGuest: true });
    if (chips) wallet.apply({ userId: u.id, amount: chips, type: 'WELCOME_BONUS', reference: 'w', idempotencyKey: `w:${u.id}` });
    return u;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    wallet = new WalletService();
    users = new UsersRepository();
    tables = new TablesService(wallet);
    tables.onModuleInit();
  });
  afterEach(() => {
    tables.onModuleDestroy();
    vi.useRealTimers();
  });

  it('classifies stakes and filters the public list', () => {
    expect([20, 100, 500, 2_000].map(stakeBand)).toEqual(['micro', 'low', 'mid', 'high']);
    expect(tables.listPublic({ stakes: 'low' }).every((t) => t.stakes === 'low')).toBe(true);
    expect(tables.listPublic({ seats: 2 }).map((t) => t.name)).toEqual(['Teal Heads-Up']);
    expect(tables.listPublic({ stakes: 'high' })).toEqual([]);
  });

  it('quick play explains its pick and opens a table from the stake template when none matches', () => {
    const a = mk('alice', 200_000);
    const r = tables.quickPlay(a, 'CASH', { stakes: 'high', seats: 9 });
    expect(r.reason).toMatch(/New high stakes table/);
    expect(tables.get(r.tableId).config).toMatchObject({ bigBlind: 2_000, maxSeats: 9, kind: 'CASH' });
    expect(tables.quickPlay(a, 'CASH').reason).toBe('Best match for your bankroll');
    const poor = mk('poor', 500);
    expect(() => tables.quickPlay(poor, 'CASH', { stakes: 'mid' })).toThrow('Not enough chips');
    try {
      tables.quickPlay(mk('broke', 0), 'CASH');
    } catch (e) {
      expect((e as { getResponse(): unknown }).getResponse()).toMatchObject({ code: 'INSUFFICIENT_CHIPS' });
    }
  });

  it('puts players at a table with their friends first', () => {
    const a = mk('alice');
    const friend = mk('friend');
    const target = tables.listPublic({ stakes: 'low' }).find((t) => t.bigBlind === 50)!;
    tables.get(target.tableId).join({ userId: friend.id, username: 'friend', avatar: 'ace' }, 1_000, 'r');
    tables.setFriendsLookup((id) => (id === a.id ? [friend.id] : []));
    expect(tables.quickPlay(a, 'CASH')).toEqual({ tableId: target.tableId, reason: 'Your friends are here' });
  });

  it('PIN-protected private tables: owner and invitees skip it, others need it, 5 misses lock', () => {
    const host = mk('host');
    const guest = mk('guest');
    const stranger = mk('stranger');
    const s = tables.createPrivate(host, { name: 'Home Game', smallBlind: 10, maxSeats: 6, pin: '4321' });
    const t = tables.get(s.tableId);
    expect(s.requiresPin).toBe(true);
    expect(s.roomCode).toMatch(/^[A-Z2-9]{6}$/);
    expect(tables.summaryOf(t, guest.id).roomCode).toBeUndefined();
    expect(tables.checkAccess(t, host.id)).toBeNull();
    expect(tables.checkAccess(t, stranger.id)).toBe('PIN_REQUIRED');
    tables.grantAccess(t.id, guest.id); // e.g. accepted invite
    expect(tables.checkAccess(t, guest.id)).toBeNull();
    const now = Date.now();
    for (let i = 0; i < 4; i++) expect(tables.checkAccess(t, stranger.id, { pin: '0000' }, now)).toBe('WRONG_PIN');
    expect(tables.checkAccess(t, stranger.id, { pin: '0000' }, now)).toBe('PIN_LOCKED');
    expect(tables.checkAccess(t, stranger.id, { pin: '4321' }, now)).toBe('PIN_LOCKED');
    expect(tables.checkAccess(t, stranger.id, { pin: '4321' }, now + 11 * 60_000)).toBeNull();
  });

  it('invite links: 6-char code, 24 h, preview + accept bypasses the PIN; only host/seated can create', () => {
    const host = mk('host');
    const friend = mk('friend');
    const s = tables.createPrivate(host, { name: 'Home Game', smallBlind: 10, maxSeats: 6, pin: '1234' });
    expect(() => tables.createInviteLink(friend, s.tableId)).toThrow('host');
    const now = Date.now();
    const link = tables.createInviteLink(host, s.tableId, now);
    expect(link.code).toMatch(/^[A-Z2-9]{6}$/);
    expect(link.url).toBe(`pokerverse://join/${link.code}`);
    expect(link.expiresAt).toBe(now + INVITE_LINK_TTL_MS);
    expect(tables.previewInviteLink(link.code.toLowerCase(), now).table.name).toBe('Home Game');
    expect(tables.acceptInviteLink(friend, link.code, now)).toEqual({ tableId: s.tableId });
    expect(tables.checkAccess(tables.get(s.tableId), friend.id)).toBeNull();
    expect(() => tables.previewInviteLink(link.code, now + INVITE_LINK_TTL_MS + 1)).toThrow('expired');
    const other = mk('other');
    expect(tables.checkAccess(tables.get(s.tableId), other.id, { inviteCode: link.code })).toBeNull();
    const cash = tables.listPublic()[0];
    expect(() => tables.createInviteLink(host, cash.tableId)).toThrow('private');
  });

  it('tournament tables only admit their seated players; anyone may watch', () => {
    const a = mk('alice');
    const t = tables.create({ name: 'MTT', kind: 'TOURNAMENT', maxSeats: 9, smallBlind: 10, bigBlind: 20, minBuyIn: 1_500, maxBuyIn: 1_500, startingStack: 1_500 });
    expect(tables.checkAccess(t, a.id)).toBe('TOURNAMENT_SEATS_ASSIGNED');
    expect(tables.checkAccess(t, a.id, { spectate: true })).toBeNull();
  });

  it('replays: participants only, own cards + showdown cards, never mucked cards', () => {
    const a = mk('alice');
    const b = mk('bob');
    const c = mk('carol');
    const s = tables.createPrivate(a, { name: 'Replay', smallBlind: 5, maxSeats: 6, waitForHost: false });
    const t = tables.get(s.tableId);
    for (const u of [a, b]) t.join({ userId: u.id, username: u.username, avatar: 'ace' }, 200, `j${u.id}`);
    vi.advanceTimersByTime(tables.timings.startDelayMs + 10);
    vi.advanceTimersByTime(tables.timings.turnMs + 10); // first actor times out and folds
    const handId = tables.handsOf(a.id)[0].handId;
    const r = tables.replayFor(handId, a.id);
    expect(r.players.find((p) => p.userId === a.id)!.holeCards).toHaveLength(2);
    expect(r.players.find((p) => p.userId === b.id)!.holeCards).toBeNull(); // folded hand, no showdown
    expect(r.steps[0].type).toBe('BLINDS');
    expect(() => tables.replayFor(handId, c.id)).toThrow('Only players');
    expect(() => tables.replayFor('nope', a.id)).toThrow('not found');
  });

  it('forgets a deleted user: stands them up with chips returned', () => {
    const a = mk('alice');
    const t = tables.listPublic()[0];
    tables.get(t.tableId).join({ userId: a.id, username: 'alice', avatar: 'ace' }, t.minBuyIn, 'r');
    tables.forgetUser(a.id);
    expect(tables.tablesOf(a.id)).toEqual([]);
    expect(wallet.getBalance(a.id).balance).toBe(10_000);
  });
});
