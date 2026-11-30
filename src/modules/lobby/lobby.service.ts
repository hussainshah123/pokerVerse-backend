import { Injectable } from '@nestjs/common';
import type { TableSummary } from '../../contracts/game.contracts.js';
import type { LobbyHomeResponse, StakeTierSummary, TableDetailsResponse } from '../../contracts/progression.contracts.js';
import { LiveOpsService } from '../liveops/liveops.module.js';
import { ProgressionService } from '../progression/progression.service.js';
import { PurchasesService } from '../purchases/purchases.service.js';
import { RewardsService } from '../rewards/rewards.module.js';
import { STAKE_BANDS, STAKE_TEMPLATES, stakeBand } from '../tables/stakes.js';
import { MAX_SPECTATORS, type Table } from '../tables/table.js';
import { TablesService } from '../tables/tables.service.js';
import { UsersRepository, type User } from '../users/users.repository.js';
import { WalletService } from '../wallet/wallet.service.js';
import { NewsService } from './news.service.js';

/** Hand-picked tables shown with a "Staff pick" badge. */
export const STAFF_PICKS = new Set(['Emerald Lounge', 'Midnight Full Ring']);

@Injectable()
export class LobbyService {
  constructor(
    private readonly tables: TablesService,
    private readonly wallet: WalletService,
    private readonly purchases: PurchasesService,
    private readonly progression: ProgressionService,
    private readonly rewards: RewardsService,
    private readonly liveops: LiveOpsService,
    private readonly news: NewsService,
    private readonly users: UsersRepository,
  ) {}

  home(user: User): LobbyHomeResponse {
    const balance = this.wallet.getBalance(user.id);
    const vip = this.purchases.vipStatus(user.id);
    const prog = this.progression.me(user.id);
    const tables = this.tables.listPublic();
    const featured = tables
      .slice()
      .sort((a, b) => Number(STAFF_PICKS.has(b.name)) - Number(STAFF_PICKS.has(a.name)) || b.seated - a.seated || b.bigBlind - a.bigBlind)
      .slice(0, 5)
      .map((t) => ({ ...t, staffPick: STAFF_PICKS.has(t.name) }));
    return {
      balance,
      vip: { active: vip.active, expiresAt: vip.expiresAt },
      level: { level: prog.level, xp: prog.xp, xpIntoLevel: prog.xpIntoLevel, xpForNext: prog.xpForNext },
      dailyReward: this.rewards.status(user),
      featuredTables: featured,
      recommendedTables: this.recommended(user.id, tables, balance.balance),
      activeEvents: this.liveops.active().map((e) => ({ id: e.id, title: e.title, endsAt: e.endsAt })),
      news: this.news.list(user.id, 3).items,
      unreadNewsCount: this.news.unreadCount(user.id),
      stakeTiers: this.stakeTiers(tables, balance.balance),
      canAffordCheapestTable: balance.balance >= this.tables.cheapestBuyIn(),
    };
  }

  /** Friends first, then comfortable bankroll (min buy-in ≤ 1/3 of balance), usual table size, busier tables. */
  recommended(userId: string, tables: TableSummary[], balance: number): TableSummary[] {
    const friends = this.tables.friends(userId);
    const seats = this.tables.preferredSeats(userId) ?? 6;
    const friendCount = (t: TableSummary) => t.players.filter((p) => friends.has(p.userId)).length;
    return tables
      .filter((t) => t.seated < t.maxSeats && t.minBuyIn <= balance && !t.players.some((p) => p.userId === userId))
      .sort(
        (a, b) =>
          friendCount(b) - friendCount(a) ||
          Number(b.minBuyIn * 3 <= balance) - Number(a.minBuyIn * 3 <= balance) ||
          Number(b.maxSeats === seats) - Number(a.maxSeats === seats) ||
          b.seated - a.seated,
      )
      .slice(0, 5);
  }

  stakeTiers(tables: TableSummary[], balance: number): StakeTierSummary[] {
    return STAKE_BANDS.map((tier) => {
      const inTier = tables.filter((t) => stakeBand(t.bigBlind) === tier);
      const tpl = STAKE_TEMPLATES[tier];
      const sbs = [tpl.smallBlind, ...inTier.map((t) => t.smallBlind)];
      const bbs = [tpl.bigBlind, ...inTier.map((t) => t.bigBlind)];
      const minBuyIn = Math.min(tpl.minBuyIn, ...inTier.map((t) => t.minBuyIn));
      return {
        tier,
        smallBlindRange: [Math.min(...sbs), Math.max(...sbs)],
        bigBlindRange: [Math.min(...bbs), Math.max(...bbs)],
        minBuyIn,
        tables: inTier.length,
        playersSeated: inTier.reduce((s, t) => s + t.seated, 0),
        affordable: balance >= minBuyIn,
      };
    });
  }

  details(user: User, table: Table): TableDetailsResponse {
    const summary = this.tables.summaryOf(table, user.id);
    const balance = this.wallet.getBalance(user.id).balance;
    const c = table.config;
    const wallet = c.kind === 'CASH' || c.kind === 'PRIVATE';
    const canAfford = !wallet || balance >= c.minBuyIn;
    let reason: string | null = null;
    if (table.seatOf(user.id) !== null) reason = 'ALREADY_SEATED';
    else if (table.isBanned(user.id)) reason = 'KICKED';
    else if (c.kind === 'TOURNAMENT') reason = 'TOURNAMENT_SEATS_ASSIGNED';
    else if (table.seatedCount() >= c.maxSeats) reason = 'TABLE_FULL';
    else if (c.pin && !this.tables.hasAccess(table, user.id)) reason = 'PIN_REQUIRED';
    else if (!canAfford) reason = 'INSUFFICIENT_CHIPS';
    return {
      table: summary,
      players: table.seatList().map((p) => {
        const u = p.isBot ? null : this.users.findById(p.userId);
        return { ...p, level: u?.level ?? null, country: u?.country ?? null };
      }),
      spectators: table.spectatorCount(),
      recent: table.recentStats(),
      minBuyIn: c.minBuyIn,
      maxBuyIn: c.maxBuyIn,
      requiresPin: !!c.pin,
      affordability: { balance, canAfford, shortfall: wallet ? Math.max(0, c.minBuyIn - balance) : 0 },
      canJoin: reason === null || reason === 'PIN_REQUIRED',
      canWatch: !table.isBanned(user.id) && (table.isSpectator(user.id) || table.spectatorCount() < MAX_SPECTATORS),
      joinBlockedReason: reason,
    };
  }
}
