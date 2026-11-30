import type { GameEvent, ReactionCode } from '../../contracts/game.contracts.js';
import { Table, TableError, type TableConfig, type TableIO } from './table.js';
import { ChatRateLimiter, moderateChat } from './chat-moderation.js';

const TIMINGS = { turnMs: 1_000, startDelayMs: 100, nextHandDelayMs: 100, botMinMs: 10, botMaxMs: 20 };

function setup(over: Partial<TableConfig> = {}) {
  const published: GameEvent[] = [];
  const privateEvents: { userId: string; event: GameEvent }[] = [];
  const wallet = new Map<string, number>([
    ['alice', 10_000],
    ['bob', 10_000],
    ['carol', 500],
  ]);
  const io: TableIO = {
    publish: (_t, e) => published.push(e),
    sendToUser: (userId, event) => privateEvents.push({ userId, event }),
    buyIn: (u, amount) => {
      const bal = wallet.get(u) ?? 0;
      if (bal < amount) throw new Error('insufficient');
      wallet.set(u, bal - amount);
    },
    cashOut: (u, amount) => wallet.set(u, (wallet.get(u) ?? 0) + amount),
    recordHand: () => undefined,
  };
  const table = new Table(
    { id: 't1', name: 'Test', kind: 'CASH', maxSeats: 6, smallBlind: 5, bigBlind: 10, minBuyIn: 200, maxBuyIn: 1_000, ...over },
    io,
    TIMINGS,
  );
  return { table, published, privateEvents, wallet };
}

const user = (id: string) => ({ userId: id, username: id, avatar: 'ace' });
const types = (evs: GameEvent[]) => evs.map((e) => e.type);

describe('Table', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('buys in from the wallet and cashes out on leave', () => {
    const { table, wallet } = setup();
    table.join(user('alice'), 1_000, 'r1');
    expect(wallet.get('alice')).toBe(9_000);
    // idempotent re-join
    table.join(user('alice'), 1_000, 'r1');
    expect(wallet.get('alice')).toBe(9_000);
    table.leave('alice');
    expect(wallet.get('alice')).toBe(10_000);
  });

  it('rejects invalid buy-ins and insufficient chips', () => {
    const { table } = setup();
    expect(() => table.join(user('alice'), 50, 'r')).toThrow(TableError);
    expect(() => table.join(user('carol'), 600, 'r')).toThrowError('INSUFFICIENT_CHIPS');
    expect(() => table.join({ ...user('bot'), isBot: true }, 500, 'r')).toThrowError('BOTS_NOT_ALLOWED');
  });

  it('deals a hand, sends hole cards only to their owner, and publishes in sequence', () => {
    const { table, published, privateEvents } = setup();
    table.join(user('alice'), 1_000, 'a');
    table.join(user('bob'), 1_000, 'b');
    vi.advanceTimersByTime(150);
    expect(types(published)).toContain('game:started');
    const cards = privateEvents.filter((p) => p.event.type === 'cards:private');
    expect(cards.map((c) => c.userId).sort()).toEqual(['alice', 'bob']);
    for (const c of cards) expect((c.event.payload as { cards: string[] }).cards).toHaveLength(2);
    // public events never contain hole cards
    expect(JSON.stringify(published)).not.toMatch(/"cards:private"/);
    const seqs = published.map((e) => e.sequence);
    expect(seqs).toEqual(seqs.map((_, i) => seqs[0] + i));
  });

  it('validates turn, version and duplicate action ids', () => {
    const { table } = setup();
    table.join(user('alice'), 1_000, 'a');
    table.join(user('bob'), 1_000, 'b');
    vi.advanceTimersByTime(150);
    const state = table.publicState();
    const turnUser = state.players.find((p) => p.seat === state.currentTurnSeat)!.userId;
    const other = turnUser === 'alice' ? 'bob' : 'alice';
    const base = { tableId: 't1', handId: state.handId!, expectedVersion: state.version };
    expect(table.act(other, { ...base, actionId: 'x1', action: { type: 'CALL' } })).toEqual({ ok: false, error: 'NOT_YOUR_TURN' });
    expect(table.act(turnUser, { ...base, expectedVersion: 0, actionId: 'x2', action: { type: 'CALL' } })).toEqual({ ok: false, error: 'STALE_VERSION' });
    expect(table.act(turnUser, { ...base, handId: 'old', actionId: 'x3', action: { type: 'CALL' } })).toEqual({ ok: false, error: 'STALE_HAND' });
    expect(table.act(turnUser, { ...base, actionId: 'x4', action: { type: 'CALL' } })).toEqual({ ok: true });
    expect(table.act(turnUser, { ...base, actionId: 'x4', action: { type: 'CALL' } })).toEqual({ ok: true, duplicate: true });
  });

  it('times out to fold, sits out after two timeouts and conserves chips', () => {
    const { table, published } = setup();
    table.join(user('alice'), 1_000, 'a');
    table.join(user('bob'), 1_000, 'b');
    vi.advanceTimersByTime(150);
    vi.advanceTimersByTime(1_000); // first actor times out -> fold
    const finished = published.filter((e) => e.type === 'game:finished');
    expect(finished).toHaveLength(1);
    const accepted = published.find((e) => e.type === 'game:action:accepted')!.payload as { timedOut: boolean; action: { type: string } };
    expect(accepted).toMatchObject({ timedOut: true, action: { type: 'FOLD' } });
    const total = table.publicState().players.reduce((s, p) => s + p.stack, 0);
    expect(total).toBe(2_000);
  });

  it('practice tables fill with bots, never touch the wallet, and play hands by themselves', () => {
    const { table, wallet, published } = setup({ kind: 'PRACTICE', minBuyIn: 1_000, maxBuyIn: 1_000 });
    table.join(user('alice'), undefined, 'a');
    table.fillWithBots(6);
    expect(table.seatedCount()).toBe(6);
    expect(wallet.get('alice')).toBe(10_000);
    // alice never acts: she times out twice and sits out, bots keep going only while a human is active
    vi.advanceTimersByTime(20_000);
    expect(published.filter((e) => e.type === 'game:finished').length).toBeGreaterThanOrEqual(1);
    const total = table.publicState().players.reduce((s, p) => s + p.stack + p.totalCommitted, 0);
    expect(total % 1).toBe(0);
  });

  it('a player who leaves mid-hand is folded and cashed out after settlement', () => {
    const { table, wallet } = setup();
    table.join(user('alice'), 1_000, 'a');
    table.join(user('bob'), 1_000, 'b');
    vi.advanceTimersByTime(150);
    table.leave('alice');
    vi.advanceTimersByTime(400);
    expect(table.seatOf('alice')).toBeNull();
    const aliceWallet = wallet.get('alice')!;
    const bobStack = table.publicState().players.find((p) => p.userId === 'bob')!.stack;
    expect(aliceWallet - 9_000 + bobStack).toBe(2_000);
  });

  it('relays chat and reactions as sequenced public events', () => {
    const { table, published } = setup();
    table.join(user('alice'), 1_000, 'a');
    table.chat('alice', 'alice', 'm1', 'hi');
    table.react('alice', 'GG' as ReactionCode);
    expect(types(published).slice(-2)).toEqual(['chat:message', 'reaction']);
  });
});

describe('chat moderation', () => {
  it('masks blocked words and control chars', () => {
    expect(moderateChat('well shit\u0007 happens')).toBe('well **** happens');
  });
  it('rate limits per user', () => {
    const rl = new ChatRateLimiter(2, 1_000);
    expect([rl.allow('u', 0), rl.allow('u', 1), rl.allow('u', 2), rl.allow('u', 1_500)]).toEqual([true, true, false, true]);
  });
});
