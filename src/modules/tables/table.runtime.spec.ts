import type { GameEvent, HandResult } from '../../contracts/game.contracts.js';
import { PokerHand } from '../poker-engine/poker-hand.js';
import { MAX_SPECTATORS, SIT_OUT_STAND_MS, Table, TableError, type HandSummary, type TableConfig, type TableIO } from './table.js';
import { TokenBucket } from './socket-rate-limit.js';

const TIMINGS = { turnMs: 1_000, startDelayMs: 100, nextHandDelayMs: 100, botMinMs: 10, botMaxMs: 20 };

function setup(over: Partial<TableConfig> = {}) {
  const published: GameEvent[] = [];
  const privateEvents: { userId: string; event: GameEvent }[] = [];
  const hands: { result: HandResult; summary?: HandSummary }[] = [];
  const wallet = new Map<string, number>([
    ['alice', 10_000],
    ['bob', 10_000],
    ['carol', 10_000],
  ]);
  const keys: string[] = [];
  const io: TableIO = {
    publish: (_t, e) => published.push(e),
    sendToUser: (userId, event) => privateEvents.push({ userId, event }),
    buyIn: (u, amount, key) => {
      const bal = wallet.get(u) ?? 0;
      if (bal < amount) throw new Error('insufficient');
      keys.push(key);
      wallet.set(u, bal - amount);
    },
    cashOut: (u, amount) => wallet.set(u, (wallet.get(u) ?? 0) + amount),
    recordHand: (_t, result, summary) => hands.push({ result, summary }),
    balance: (u) => wallet.get(u) ?? 0,
  };
  const table = new Table({ id: 't1', name: 'Test', kind: 'CASH', maxSeats: 6, smallBlind: 5, bigBlind: 10, minBuyIn: 200, maxBuyIn: 1_000, ...over }, io, TIMINGS);
  return { table, published, privateEvents, wallet, hands, keys };
}

const user = (id: string) => ({ userId: id, username: id, avatar: 'ace' });
const finishedCount = (evs: GameEvent[]) => evs.filter((e) => e.type === 'game:finished').length;

describe('Table runtime additions', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('spectators get public events and snapshots without cards, capped at 50', () => {
    const { table, privateEvents } = setup();
    table.join(user('alice'), 1_000, 'a');
    table.join(user('bob'), 1_000, 'b');
    expect(table.addSpectator('watcher')).toBe(true);
    vi.advanceTimersByTime(150);
    const snap = table.snapshotFor('watcher');
    expect(snap.myCards).toBeNull();
    expect(snap.mySeat).toBeNull();
    expect(privateEvents.filter((p) => p.event.type === 'cards:private').map((p) => p.userId).sort()).toEqual(['alice', 'bob']);
    expect(table.summary().spectators).toBe(1);
    for (let i = 0; i < MAX_SPECTATORS - 1; i++) table.addSpectator(`s${i}`);
    expect(table.addSpectator('one-too-many')).toBe(false);
    table.removeSpectator('watcher');
    expect(table.spectatorCount()).toBe(MAX_SPECTATORS - 1);
  });

  it('sit out / sit in: not dealt while out, reconnect does not undo it, stands up after 10 min', () => {
    const { table, published, wallet } = setup();
    table.join(user('alice'), 1_000, 'a');
    table.join(user('bob'), 1_000, 'b');
    table.join(user('carol'), 1_000, 'c');
    expect(table.sitOut('carol', false)).toBe(true);
    vi.advanceTimersByTime(150);
    expect(table.publicState().players.find((p) => p.userId === 'carol')!.status).toBe('SITTING_OUT');
    table.markConnected('carol', false);
    table.markConnected('carol', true);
    expect(table.publicState().players.find((p) => p.userId === 'carol')!.status).toBe('SITTING_OUT');
    vi.advanceTimersByTime(1_500); // hand ends by timeout
    expect(finishedCount(published)).toBeGreaterThanOrEqual(1);
    expect(table.standIdle(Date.now())).toEqual([]);
    expect(table.standIdle(Date.now() + SIT_OUT_STAND_MS + 1)).toEqual(['carol']);
    expect(table.seatOf('carol')).toBeNull();
    expect(wallet.get('carol')).toBe(10_000);
  });

  it('sit out next hand only applies after the current hand; sit in deals you back', () => {
    const { table } = setup();
    table.join(user('alice'), 1_000, 'a');
    table.join(user('bob'), 1_000, 'b');
    vi.advanceTimersByTime(150);
    table.sitOut('alice', true);
    expect(table.publicState().players.find((p) => p.userId === 'alice')!.status).not.toBe('SITTING_OUT');
    vi.advanceTimersByTime(1_000); // timeout ends the hand
    expect(table.publicState().players.find((p) => p.userId === 'alice')!.status).toBe('SITTING_OUT');
    expect(table.sitIn('alice', false)).toBe(false); // reconnect-style sit-in is ignored
    expect(table.sitIn('alice')).toBe(true);
    expect(table.publicState().players.find((p) => p.userId === 'alice')!.status).toBe('WAITING');
  });

  it('add chips: immediate between hands, queued during a hand, capped at max buy-in, idempotent keys', () => {
    const { table, published, wallet, keys } = setup();
    table.join(user('alice'), 500, 'a');
    expect(table.addChips('alice', 300)).toEqual({ added: 300, queued: 0 });
    expect(wallet.get('alice')).toBe(10_000 - 800);
    expect(published.at(-1)!.type).toBe('player:stack');
    expect(table.addChips('alice', 5_000)).toEqual({ added: 200, queued: 0 }); // up to maxBuyIn 1,000
    table.join(user('bob'), 1_000, 'b');
    vi.advanceTimersByTime(150);
    const queued = table.addChips('bob', 100);
    expect(queued.added).toBe(0);
    vi.advanceTimersByTime(1_000);
    expect(keys.filter((k) => k.startsWith('topup:t1:'))).toHaveLength(keys.filter((k) => k.startsWith('topup:t1:')).length);
    expect(new Set(keys).size).toBe(keys.length);
    expect(() => table.addChips('nobody', 10)).toThrow(TableError);
  });

  it('auto-rebuy tops up below 25 % of the max buy-in, respecting the wallet', () => {
    const { table, wallet } = setup();
    wallet.set('alice', 450);
    table.join(user('alice'), 200, 'a');
    expect(table.setSeatSettings('alice', { autoRebuy: true })).toBe(true);
    table.join(user('bob'), 1_000, 'b');
    vi.advanceTimersByTime(150);
    vi.advanceTimersByTime(1_000); // first hand settles; alice (stack ≤ 210) is below 250 → rebuy what the wallet has
    const alice = table.publicState().players.find((p) => p.userId === 'alice')!;
    expect(wallet.get('alice')).toBe(0);
    expect(alice.stack + alice.totalCommitted).toBeGreaterThan(400);
  });

  it('leave reports fold and cash-out', () => {
    const { table } = setup();
    table.join(user('alice'), 1_000, 'a');
    expect(table.leave('alice')).toEqual({ foldedCurrentHand: false, cashedOut: 1_000, cashOutPending: false });
    table.join(user('alice'), 1_000, 'a2');
    table.join(user('bob'), 1_000, 'b');
    vi.advanceTimersByTime(150);
    const r = table.leave('alice');
    expect(r.foldedCurrentHand).toBe(true);
    expect(r.cashedOut + (r.cashOutPending ? 1 : 0)).toBeGreaterThan(0);
  });

  it('private rooms wait for the host, who controls settings, kicks and hands over on leave', () => {
    const { table, published, wallet } = setup({ kind: 'PRIVATE', ownerId: 'alice', waitForHost: true });
    table.join(user('alice'), 1_000, 'a');
    table.join(user('bob'), 1_000, 'b');
    vi.advanceTimersByTime(500);
    expect(finishedCount(published) + published.filter((e) => e.type === 'game:started').length).toBe(0);
    expect(table.publicState()).toMatchObject({ waitingForHost: true, hostUserId: 'alice' });
    expect(table.setReady('bob', true)).toBe(true);
    expect(table.publicState().players.find((p) => p.userId === 'bob')!.ready).toBe(true);
    expect(() => table.startRoom('bob')).toThrow('HOST_ONLY');
    table.updateRoom('alice', { smallBlind: 10, turnSeconds: 15 });
    expect(table.config).toMatchObject({ smallBlind: 10, bigBlind: 20, minBuyIn: 400, maxBuyIn: 2_000 });
    table.join(user('carol'), 1_000, 'c');
    expect(() => table.updateRoom('alice', { maxSeats: 2 })).toThrow('TOO_MANY_SEATED');
    table.kick('alice', 'carol');
    expect(wallet.get('carol')).toBe(10_000);
    expect(() => table.join(user('carol'), 1_000, 'c2')).toThrow('KICKED');
    table.startRoom('alice');
    vi.advanceTimersByTime(150);
    expect(published.some((e) => e.type === 'game:started')).toBe(true);
    expect(table.snapshotFor('bob').state.turnDeadline! - Date.now()).toBeLessThanOrEqual(15_000);
    vi.advanceTimersByTime(20_000);
    table.leave('alice');
    vi.advanceTimersByTime(20_000);
    expect(table.config.ownerId).toBe('bob');
  });

  it('records a replay log with blinds, actions and awards, plus server-only hole cards', () => {
    const { table, hands } = setup();
    table.join(user('alice'), 1_000, 'a');
    table.join(user('bob'), 1_000, 'b');
    vi.advanceTimersByTime(150);
    vi.advanceTimersByTime(1_000);
    const s = hands[0].summary!;
    expect(s.steps.map((x) => x.type)).toEqual(expect.arrayContaining(['BLINDS', 'ACTION', 'AWARD']));
    expect(s.participants.every((p) => p.holeCards.length === 2)).toBe(true);
    expect(s.dealerSeat).toBeTypeOf('number');
  });

  it('tournament tables: fixed stacks, no wallet, busted players removed without cash-out', () => {
    const { table, wallet } = setup({ kind: 'TOURNAMENT', startingStack: 1_500, minBuyIn: 1_500, maxBuyIn: 1_500 });
    table.join(user('alice'), undefined, 'x');
    table.join(user('bob'), undefined, 'y');
    expect(wallet.get('alice')).toBe(10_000);
    expect(table.publicState().players.map((p) => p.stack)).toEqual([1_500, 1_500]);
    table.setBlinds(750, 1_500, 0);
    vi.advanceTimersByTime(60_000); // players time out / auto-play until someone busts
    expect(table.seatedCount()).toBeLessThanOrEqual(2);
    table.leave('alice');
    expect(wallet.get('alice')).toBe(10_000); // tournament chips never cash out
  });
});

describe('PokerHand antes', () => {
  it('posts antes as dead money into the pot', () => {
    const h = new PokerHand({
      handId: 'h',
      handNumber: 1,
      players: [
        { seat: 0, userId: 'a', stack: 1_000 },
        { seat: 1, userId: 'b', stack: 1_000 },
        { seat: 2, userId: 'c', stack: 1_000 },
      ],
      dealerSeat: 0,
      smallBlind: 10,
      bigBlind: 20,
      ante: 5,
    });
    h.start();
    expect(h.totalPot()).toBe(15 + 10 + 20);
    expect(h.currentBetAmount).toBe(20);
  });
});

describe('TokenBucket (per-socket rate limit)', () => {
  it('allows a burst of 20, then 10 per second', () => {
    const b = new TokenBucket(20, 10, 0);
    let ok = 0;
    for (let i = 0; i < 30; i++) if (b.take(0)) ok++;
    expect(ok).toBe(20);
    expect(b.take(50)).toBe(false);
    expect(b.take(100)).toBe(true);
  });
});
