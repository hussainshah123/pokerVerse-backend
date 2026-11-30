/**
 * Test fixture (imported by *.spec.ts only): the progression stack wired with
 * real services and in-memory stores, plus helpers to feed synthetic hands.
 */
import type { HandResult, TableKind } from '../../contracts/game.contracts.js';
import { AnalyticsService } from '../analytics/analytics.service.js';
import { CosmeticsService } from '../cosmetics/cosmetics.service.js';
import { LiveOpsService } from '../liveops/liveops.module.js';
import { LeaderboardsService } from '../leaderboards/leaderboards.service.js';
import { MissionsService } from '../missions/missions.service.js';
import { PurchasesService } from '../purchases/purchases.service.js';
import type { RcSubscriber, RevenueCatClient } from '../purchases/revenuecat.client.js';
import { RewardsService } from '../rewards/rewards.module.js';
import type { HandActionRecord, HandSummary } from '../tables/table.js';
import { TablesService } from '../tables/tables.service.js';
import { AvatarsService } from '../users/avatars.service.js';
import { UsersRepository, type User } from '../users/users.repository.js';
import { WalletService } from '../wallet/wallet.service.js';
import { PrivacyHooks } from './privacy-hooks.js';
import { ProgressionService } from './progression.service.js';
import { SeasonService } from './season.service.js';

export interface Note {
  userId: string;
  type: string;
  payload: any;
}

export function makeWorld() {
  const wallet = new WalletService();
  const users = new UsersRepository();
  const tables = new TablesService(wallet);
  const notes: Note[] = [];
  tables.setBroadcaster({ toTable: () => undefined, toUser: (userId, e) => notes.push({ userId, type: e.type, payload: e.payload }) });
  const rc = { getSubscriber: async () => emptySub() } as unknown as RevenueCatClient;
  const purchases = new PurchasesService(rc, wallet);
  const avatars = new AvatarsService();
  const cosmetics = new CosmeticsService(purchases, users, avatars);
  cosmetics.onModuleInit();
  const liveops = new LiveOpsService();
  liveops.setEvents([]);
  const season = new SeasonService(wallet, purchases, cosmetics, tables);
  const rewards = new RewardsService(users, wallet);
  const privacy = new PrivacyHooks();
  const progression = new ProgressionService(users, wallet, tables, cosmetics, purchases, liveops, season, rewards, privacy);
  progression.onModuleInit();
  const analytics = new AnalyticsService(tables, wallet);
  analytics.onModuleInit();
  const missions = new MissionsService(tables, wallet, purchases, cosmetics, liveops, progression, season, analytics);
  missions.onModuleInit();
  const boards = new LeaderboardsService(tables, users, progression, privacy);
  boards.onModuleInit();
  const user = (name: string): User => users.create({ email: null, username: name, passwordHash: null, isGuest: true });
  return { wallet, users, tables, notes, purchases, avatars, cosmetics, liveops, season, rewards, privacy, progression, analytics, missions, boards, user };
}

export type World = ReturnType<typeof makeWorld>;

export function emptySub(): RcSubscriber {
  return { non_subscriptions: {}, subscriptions: {}, entitlements: {} };
}

/** Makes the user VIP (lifetime product) through the real purchase path. */
export function makeVip(w: World, userId: string): void {
  process.env.ALLOW_SANDBOX_PURCHASES = 'true';
  w.purchases.apply(userId, { ...emptySub(), non_subscriptions: { lifetime: [{ id: `life-${userId}`, purchase_date: '2026-01-01T00:00:00Z', store: 'test_store', is_sandbox: true }] } });
}

export interface FakePlayer {
  userId: string;
  delta: number;
  startStack?: number;
  sawFlop?: boolean;
  allIn?: boolean;
  folded?: boolean;
  /** Shown at showdown with this hand. */
  showdown?: { handName: string; bestFive?: string[]; cards?: string[] };
  isBot?: boolean;
}

let handSeq = 0;

/** Feeds one synthetic finished hand through TablesService (all listeners run). */
export function playHand(
  w: World,
  opts: { kind?: TableKind; bigBlind?: number; players: FakePlayer[]; actions?: Partial<HandActionRecord>[]; at?: number; tableId?: string },
): { result: HandResult; summary: HandSummary; tableId: string } {
  const kind = opts.kind ?? 'CASH';
  const bb = opts.bigBlind ?? 100;
  const tableId =
    opts.tableId ??
    w.tables.create({ name: 'T', kind, maxSeats: 6, smallBlind: bb / 2, bigBlind: bb, minBuyIn: bb * 20, maxBuyIn: bb * 100, startingStack: kind === 'TOURNAMENT' ? 1_500 : undefined }).id;
  const handId = `h${++handSeq}`;
  const at = opts.at ?? Date.now();
  const players = opts.players.map((p, seat) => ({ ...p, seat, startStack: p.startStack ?? 10_000 }));
  const losses = players.filter((p) => p.delta < 0).reduce((s, p) => s - p.delta, 0);
  const winners = players.filter((p) => p.delta > 0);
  const showdown = players.filter((p) => p.showdown);
  const result: HandResult = {
    handId,
    handNumber: handSeq,
    board: [],
    awards: winners.length
      ? [{ potIndex: 0, amount: losses + winners.reduce((s, p) => s + p.delta, 0) / 2, winners: winners.map((p) => ({ seat: p.seat, userId: p.userId, amount: p.delta + losses / winners.length / 2 })), handName: winners[0].showdown?.handName ?? null }]
      : [],
    showdown: showdown.map((p) => ({ seat: p.seat, userId: p.userId, cards: p.showdown!.cards ?? ['As', 'Ks'], handName: p.showdown!.handName, bestFive: p.showdown!.bestFive ?? ['As', 'Ks', 'Qs', 'Js', 'Ts'] })),
    deltas: players.map((p) => ({ seat: p.seat, userId: p.userId, delta: p.delta })),
    wentToShowdown: showdown.length > 0,
  };
  const summary: HandSummary = {
    tableId,
    kind,
    smallBlind: bb / 2,
    bigBlind: bb,
    participants: players.map((p) => ({
      seat: p.seat,
      userId: p.userId,
      isBot: !!p.isBot,
      startStack: p.startStack,
      endStack: p.startStack + p.delta,
      sawFlop: !!p.sawFlop,
      wentAllIn: !!p.allIn,
      folded: !!p.folded,
      holeCards: p.showdown?.cards ?? ['2c', '7d'],
      username: p.userId,
    })),
    actions: (opts.actions ?? []).map((a) => ({ seat: 0, userId: '', street: 'PREFLOP', type: 'CALL', amount: 0, latencyMs: null, timedOut: false, ...a }) as HandActionRecord),
    busted: players.filter((p) => p.startStack + p.delta === 0).map((p) => p.userId),
    startedAt: at - 1_000,
    finishedAt: at,
    handNumber: handSeq,
    tableName: 'T',
    dealerSeat: 0,
    smallBlindSeat: 0,
    bigBlindSeat: 1,
    steps: [],
  };
  (w.tables as unknown as { recordHand(t: string, r: HandResult, s: HandSummary): void }).recordHand(tableId, result, summary);
  return { result, summary, tableId };
}
