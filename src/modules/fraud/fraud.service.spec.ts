import { makeWorld, playHand, type World } from '../progression/test-world.fixture.js';
import { FraudService, MIN_LATENCY_SAMPLES, SOFTPLAY_MIN_HANDS } from './fraud.service.js';

describe('FraudService (synthetic data)', () => {
  let w: World;
  let fraud: FraudService;
  beforeEach(() => {
    w = makeWorld();
    fraud = new FraudService(w.tables);
    fraud.onModuleInit();
  });
  const types = () => fraud.list().map((c) => c.type);

  it('flags sub-human and metronome-regular action timing, but not human timing', () => {
    const fast = 'fast';
    const human = 'human';
    for (let i = 0; i < MIN_LATENCY_SAMPLES; i++) {
      playHand(w, {
        kind: 'PRACTICE',
        players: [{ userId: fast, delta: 0 }, { userId: human, delta: 0 }],
        actions: [
          { userId: fast, latencyMs: 250, type: 'CALL' },
          { userId: human, latencyMs: 1_500 + ((i * 7_919) % 6_000), type: 'CALL' },
        ],
      });
    }
    const flagged = fraud.list().filter((c) => c.userIds.includes(fast)).map((c) => c.type);
    expect(flagged).toEqual(expect.arrayContaining(['BOT_SPEED', 'BOT_REGULAR_TIMING']));
    expect(fraud.list().some((c) => c.userIds.includes(human))).toBe(false);
  });

  it('flags repeated big losses folded to the same opponent (chip dumping) with evidence', () => {
    for (let i = 0; i < 3; i++) {
      playHand(w, { kind: 'PRIVATE', players: [{ userId: 'dumper', delta: -3_000, folded: true }, { userId: 'receiver', delta: 3_000 }] });
    }
    const c = fraud.list().find((x) => x.type === 'CHIP_DUMPING')!;
    expect(c.userIds.sort()).toEqual(['dumper', 'receiver']);
    expect(c.evidence).toMatchObject({ from: 'dumper', to: 'receiver', totalChips: 9_000 });
    expect((c.evidence.hands as string[]).length).toBe(3);
    expect(c.status).toBe('OPEN');
  });

  it('does not flag normal losses at showdown or on practice tables', () => {
    for (let i = 0; i < 5; i++) {
      playHand(w, { players: [{ userId: 'a', delta: -3_000 }, { userId: 'b', delta: 3_000 }] });
      playHand(w, { kind: 'PRACTICE', players: [{ userId: 'a', delta: -3_000, folded: true }, { userId: 'b', delta: 3_000 }] });
    }
    expect(types()).not.toContain('CHIP_DUMPING');
  });

  it('flags two aggressive players who never bet into each other (soft play)', () => {
    for (let i = 0; i < SOFTPLAY_MIN_HANDS; i++) {
      // x and y share a flop with z; both bet into z only after z folded? No: they only bet when the other is gone.
      playHand(w, {
        players: [
          { userId: 'x', delta: 0, sawFlop: true },
          { userId: 'y', delta: 0, sawFlop: true },
        ],
        actions: [
          { userId: 'x', street: 'FLOP', type: 'CHECK' },
          { userId: 'y', street: 'FLOP', type: 'CHECK' },
        ],
      });
      // Against others they are aggressive.
      playHand(w, {
        players: [
          { userId: 'x', delta: 100, sawFlop: true },
          { userId: `o${i}`, delta: -100, sawFlop: true },
        ],
        actions: [{ userId: 'x', street: 'FLOP', type: 'BET' }],
      });
      playHand(w, {
        players: [
          { userId: 'y', delta: 100, sawFlop: true },
          { userId: `q${i}`, delta: -100, sawFlop: true },
        ],
        actions: [{ userId: 'y', street: 'TURN', type: 'RAISE' }],
      });
    }
    const c = fraud.list().find((x) => x.type === 'SOFT_PLAY_COLLUSION')!;
    expect(c.userIds).toEqual(['x', 'y']);
    expect(c.evidence).toMatchObject({ sharedPostflopHands: SOFTPLAY_MIN_HANDS, aggressionBetweenThem: 0 });
  });

  it('flags many accounts on one device and same-device players in one hand (hashed ids)', () => {
    fraud.recordDevice('u1', 'device-AAAA-1111');
    fraud.recordDevice('u2', 'device-AAAA-1111');
    playHand(w, { players: [{ userId: 'u1', delta: 10 }, { userId: 'u2', delta: -10 }] });
    expect(types()).toContain('MULTI_ACCOUNT_SAME_TABLE');
    fraud.recordDevice('u3', 'device-AAAA-1111');
    const c = fraud.list().find((x) => x.type === 'MULTI_ACCOUNT_DEVICE')!;
    expect(c.userIds).toEqual(['u1', 'u2', 'u3']);
    expect(JSON.stringify(c.evidence)).not.toContain('device-AAAA');
  });
});
