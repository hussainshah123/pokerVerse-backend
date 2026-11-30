import { Injectable, type OnModuleInit } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { HandSummary } from '../tables/table.js';
import { TablesService, type FinishedHand } from '../tables/tables.service.js';

export type FraudCaseType =
  | 'BOT_SPEED'
  | 'BOT_REGULAR_TIMING'
  | 'CHIP_DUMPING'
  | 'SOFT_PLAY_COLLUSION'
  | 'MULTI_ACCOUNT_DEVICE'
  | 'MULTI_ACCOUNT_SAME_TABLE';

export interface FraudCase {
  id: string;
  type: FraudCaseType;
  userIds: string[];
  /** 0..100: how strong the signal is. Never acted on automatically. */
  score: number;
  status: 'OPEN';
  evidence: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export const LATENCY_SAMPLE = 200;
export const MIN_LATENCY_SAMPLES = 30;
export const SUB_HUMAN_MEDIAN_MS = 400;
export const REGULAR_CV = 0.08;
export const DUMP_MIN_BB = 20;
export const DUMP_MIN_EVENTS = 3;
const DUMP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const SOFTPLAY_MIN_HANDS = 20;
export const DEVICE_ACCOUNT_LIMIT = 3;

const median = (xs: number[]) => {
  const s = xs.slice().sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/**
 * Anti-cheat signals (spec §17.3). Produces review cases with evidence; it
 * never bans or blocks anyone by itself (human review + appeal).
 *
 * - Timing: action latency too fast (median < 400 ms) or too regular (CV < 0.08).
 * - Chip dumping: the same loser repeatedly puts ≥ 20 BB in and folds to the same winner.
 * - Soft play: two players who share many post-flop pots but never bet/raise into each other.
 * - Multi-accounting: one device id (`x-device-id`, stored hashed) on ≥ 3 accounts, or two
 *   accounts from one device dealt into the same hand.
 */
@Injectable()
export class FraudService implements OnModuleInit {
  private readonly latencies = new Map<string, number[]>();
  private readonly dumps = new Map<string, { at: number; handId: string; amount: number; bb: number }[]>();
  /** pair "a|b" -> shared post-flop hands / hands with aggression between them */
  private readonly pairs = new Map<string, { co: number; aggressive: number; handIds: string[] }>();
  /** user -> post-flop hands / hands with own post-flop aggression */
  private readonly aggression = new Map<string, { hands: number; aggressive: number }>();
  private readonly devices = new Map<string, Set<string>>();
  private readonly deviceOf = new Map<string, string>();
  private readonly cases = new Map<string, FraudCase>();
  clock: () => number = () => Date.now();

  constructor(private readonly tables: TablesService) {}

  onModuleInit(): void {
    this.tables.onHandFinished((hand) => this.onHand(hand));
  }

  list(): FraudCase[] {
    return [...this.cases.values()].sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
  }

  private open(type: FraudCaseType, userIds: string[], score: number, evidence: Record<string, unknown>): FraudCase {
    const ids = [...new Set(userIds)].sort();
    const key = `${type}:${ids.join(',')}`;
    const now = this.clock();
    const existing = this.cases.get(key);
    if (existing) {
      existing.score = Math.max(existing.score, Math.round(score));
      existing.evidence = evidence;
      existing.updatedAt = now;
      return existing;
    }
    const c: FraudCase = { id: randomUUID(), type, userIds: ids, score: Math.round(score), status: 'OPEN', evidence, createdAt: now, updatedAt: now };
    this.cases.set(key, c);
    return c;
  }

  // ------------------------------------------------------------ devices --

  recordDevice(userId: string, rawDeviceId: string): void {
    const device = createHash('sha256').update(rawDeviceId).digest('hex').slice(0, 24);
    if (this.deviceOf.get(userId) === device) return;
    this.deviceOf.set(userId, device);
    let set = this.devices.get(device);
    if (!set) this.devices.set(device, (set = new Set()));
    set.add(userId);
    if (set.size >= DEVICE_ACCOUNT_LIMIT) {
      this.open('MULTI_ACCOUNT_DEVICE', [...set], Math.min(100, 30 + 15 * set.size), { deviceHash: device, accounts: set.size });
    }
  }

  // ------------------------------------------------------------ hands ----

  onHand(hand: FinishedHand): void {
    const s = hand.summary;
    const humans = s.participants.filter((p) => !p.isBot);
    this.timing(s);
    if (hand.kind === 'PRACTICE' || humans.length < 2) return;
    this.sameTableDevices(s, humans.map((p) => p.userId));
    if (hand.kind === 'CASH' || hand.kind === 'PRIVATE') this.chipDumping(hand);
    this.softPlay(s);
  }

  private timing(s: HandSummary): void {
    for (const a of s.actions) {
      if (a.latencyMs === null || a.timedOut || a.userId.startsWith('bot:')) continue;
      const list = this.latencies.get(a.userId) ?? [];
      list.push(a.latencyMs);
      if (list.length > LATENCY_SAMPLE) list.shift();
      this.latencies.set(a.userId, list);
      if (list.length < MIN_LATENCY_SAMPLES) continue;
      const med = median(list);
      const mean = list.reduce((x, y) => x + y, 0) / list.length;
      const sd = Math.sqrt(list.reduce((x, y) => x + (y - mean) ** 2, 0) / list.length);
      const cv = mean ? sd / mean : 0;
      if (med < SUB_HUMAN_MEDIAN_MS) this.open('BOT_SPEED', [a.userId], 100 - med / 8, { medianMs: Math.round(med), samples: list.length });
      if (cv < REGULAR_CV) this.open('BOT_REGULAR_TIMING', [a.userId], 100 - cv * 500, { cv: Number(cv.toFixed(3)), meanMs: Math.round(mean), samples: list.length });
    }
  }

  private sameTableDevices(s: HandSummary, userIds: string[]): void {
    const byDevice = new Map<string, string[]>();
    for (const u of userIds) {
      const d = this.deviceOf.get(u);
      if (d) byDevice.set(d, [...(byDevice.get(d) ?? []), u]);
    }
    for (const [device, us] of byDevice) {
      if (us.length >= 2) this.open('MULTI_ACCOUNT_SAME_TABLE', us, 80, { deviceHash: device, tableId: s.tableId, handId: '' });
    }
  }

  private chipDumping(hand: FinishedHand): void {
    const { result, summary: s } = hand;
    const bb = s.bigBlind;
    for (const loser of s.participants) {
      if (loser.isBot || !loser.folded) continue;
      const lost = -(result.deltas.find((d) => d.userId === loser.userId)?.delta ?? 0);
      if (lost < DUMP_MIN_BB * bb) continue;
      const winners = new Set(result.awards.flatMap((a) => a.winners.map((w) => w.userId)));
      for (const w of winners) {
        if (w === loser.userId || w.startsWith('bot:')) continue;
        const key = `${loser.userId}>${w}`;
        const now = this.clock();
        const list = (this.dumps.get(key) ?? []).filter((e) => now - e.at < DUMP_WINDOW_MS);
        list.push({ at: now, handId: result.handId, amount: lost, bb });
        this.dumps.set(key, list);
        if (list.length >= DUMP_MIN_EVENTS) {
          const total = list.reduce((x, e) => x + e.amount, 0);
          this.open('CHIP_DUMPING', [loser.userId, w], Math.min(100, 40 + 10 * list.length), {
            from: loser.userId,
            to: w,
            hands: list.map((e) => e.handId),
            totalChips: total,
            pattern: `${list.length} hands folding after putting ≥ ${DUMP_MIN_BB} BB in`,
          });
        }
      }
    }
  }

  private softPlay(s: HandSummary): void {
    const flopPlayers = s.participants.filter((p) => !p.isBot && p.sawFlop).map((p) => p.userId);
    if (flopPlayers.length < 2) return;
    // Replay post-flop actions, tracking who is still in, to find aggression aimed at each opponent.
    const live = new Set(flopPlayers);
    const aggressor = new Map<string, Set<string>>();
    for (const a of s.actions) {
      if (a.street === 'PREFLOP') continue;
      if (a.type === 'FOLD') live.delete(a.userId);
      if (a.type === 'BET' || a.type === 'RAISE' || a.type === 'ALL_IN') {
        const set = aggressor.get(a.userId) ?? new Set<string>();
        for (const o of live) if (o !== a.userId) set.add(o);
        aggressor.set(a.userId, set);
      }
    }
    for (const u of flopPlayers) {
      const g = this.aggression.get(u) ?? { hands: 0, aggressive: 0 };
      g.hands++;
      if (aggressor.has(u)) g.aggressive++;
      this.aggression.set(u, g);
    }
    for (let i = 0; i < flopPlayers.length; i++) {
      for (let j = i + 1; j < flopPlayers.length; j++) {
        const [a, b] = [flopPlayers[i], flopPlayers[j]].sort();
        const key = `${a}|${b}`;
        const p = this.pairs.get(key) ?? { co: 0, aggressive: 0, handIds: [] };
        p.co++;
        if (aggressor.get(a)?.has(b) || aggressor.get(b)?.has(a)) p.aggressive++;
        p.handIds.push(s.tableId);
        if (p.handIds.length > 20) p.handIds.shift();
        this.pairs.set(key, p);
        if (p.co < SOFTPLAY_MIN_HANDS || p.aggressive / p.co > 0.02) continue;
        const ga = this.aggression.get(a)!;
        const gb = this.aggression.get(b)!;
        const rate = (g: { hands: number; aggressive: number }) => g.aggressive / Math.max(1, g.hands);
        // Only suspicious when both are aggressive against everyone else.
        if (rate(ga) >= 0.2 && rate(gb) >= 0.2) {
          this.open('SOFT_PLAY_COLLUSION', [a, b], Math.min(100, 30 + p.co), {
            sharedPostflopHands: p.co,
            aggressionBetweenThem: p.aggressive,
            overallAggression: { [a]: Number(rate(ga).toFixed(2)), [b]: Number(rate(gb).toFixed(2)) },
          });
        }
      }
    }
  }
}
