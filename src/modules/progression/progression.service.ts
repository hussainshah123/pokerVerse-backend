import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, Optional, type OnModuleInit } from '@nestjs/common';
import { PrivacyService } from '../social/privacy.service.js';
import {
  ExtraServerEvents,
  REACTION_PACKS,
  type AchievementDetail,
  type AchievementRarity,
  type AchievementView,
  type ClaimResponse,
  type DetailedStatsResponse,
  type GameModeKey,
  type LevelsResponse,
  type LevelStep,
  type ProgressionResponse,
  type XpGain,
  type XpSource,
} from '../../contracts/progression.contracts.js';
import { CosmeticsService } from '../cosmetics/cosmetics.service.js';
import { LiveOpsService } from '../liveops/liveops.module.js';
import { PurchasesService } from '../purchases/purchases.service.js';
import { RewardsService } from '../rewards/rewards.module.js';
import { factsFor, handRank, type UserHandFacts } from '../tables/hand-facts.js';
import { TablesService } from '../tables/tables.service.js';
import { UsersRepository } from '../users/users.repository.js';
import { WalletService } from '../wallet/wallet.service.js';
import { ACHIEVEMENTS, ACHIEVEMENT_BY_ID, type AchievementMetrics } from './achievements.catalog.js';
import { handXp, levelForXp, levelReward, MAX_LEVEL, xpForLevel } from './level-curve.js';
import { PrivacyHooks } from './privacy-hooks.js';
import { SeasonService } from './season.service.js';

const DAY = 24 * 60 * 60 * 1000;
const XP_LOG_SIZE = 20;
const DAYS_KEPT = 60;
export const ACHIEVEMENT_CLAIM_XP = 50;
export const DAILY_CLAIM_XP = 10;

interface StatsRow {
  handsPlayed: number;
  handsWon: number;
  showdownsSeen: number;
  showdownsWon: number;
  biggestPotWon: number;
  chipsWon: number;
  chipsLost: number;
  allInsTotal: number;
  allInsWon: number;
  vpipHands: number;
  pfrHands: number;
  playersBusted: number;
  winsByHand: Record<string, number>;
  bestHand: { name: string; rank: number; cards: string[]; at: number } | null;
  byMode: Record<GameModeKey, { hands: number; won: number }>;
  tournaments: { played: number; won: number; top3: number };
  /** UTC day -> hands / net cash chips (last 60 days). */
  days: Map<string, { hands: number; net: number }>;
  daysPlayed: number;
  clubJoined: number;
  achievements: Map<string, { unlockedAt: number; claimedAt: number | null }>;
  xpLog: XpGain[];
}

const dayKey = (t: number) => new Date(t).toISOString().slice(0, 10);
const pct = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : 0);

/**
 * XP, levels, lifetime stats and achievements. Fed by every finished hand
 * (TablesService.onHandFinished) and by reward claims. Level-up chips are
 * paid once per level (`levelup:<user>:<level>`), achievement rewards once
 * per achievement (`achievement:<user>:<id>`).
 */
@Injectable()
export class ProgressionService implements OnModuleInit {
  private readonly log = new Logger(ProgressionService.name);
  private readonly rows = new Map<string, StatsRow>();
  clock: () => number = () => Date.now();

  constructor(
    private readonly users: UsersRepository,
    private readonly wallet: WalletService,
    private readonly tables: TablesService,
    private readonly cosmetics: CosmeticsService,
    private readonly purchases: PurchasesService,
    private readonly liveops: LiveOpsService,
    private readonly season: SeasonService,
    private readonly rewards: RewardsService,
    private readonly privacy: PrivacyHooks,
    @Optional() private readonly socialPrivacy?: PrivacyService,
  ) {}

  onModuleInit(): void {
    this.tables.onHandFinished((hand) => {
      for (const f of factsFor(hand)) this.onHand(f);
    });
    this.rewards.claims.subscribe(({ userId }) => this.addXp(userId, DAILY_CLAIM_XP, 'DAILY'));
    this.users.deletions?.subscribe((userId) => this.rows.delete(userId));
    // Accounts/social privacy settings drive leaderboard and public-stats visibility.
    if (this.socialPrivacy) {
      const sp = this.socialPrivacy;
      this.privacy.setShowInLeaderboards((id) => sp.showsInLeaderboards(id));
    }
    this.tables.setPlayerDecorator((userId) => ({
      ...this.cosmetics.decoration(userId),
      level: this.users.findById(userId)?.level,
      vip: this.purchases.vipStatus(userId).active,
    }));
    this.tables.setReactionGate((userId, code) => {
      const pack = REACTION_PACKS[code];
      return !pack || this.cosmetics.usable(userId, pack);
    });
    this.tables.setThemeLookup((userId) => this.cosmetics.tableTheme(userId));
    this.cosmetics.notify = (userId, type, payload) => this.tables.notifyUser(userId, type, payload);
  }

  private row(userId: string): StatsRow {
    let r = this.rows.get(userId);
    if (!r) {
      r = {
        handsPlayed: 0,
        handsWon: 0,
        showdownsSeen: 0,
        showdownsWon: 0,
        biggestPotWon: 0,
        chipsWon: 0,
        chipsLost: 0,
        allInsTotal: 0,
        allInsWon: 0,
        vpipHands: 0,
        pfrHands: 0,
        playersBusted: 0,
        winsByHand: {},
        bestHand: null,
        byMode: { CASH: { hands: 0, won: 0 }, PRIVATE: { hands: 0, won: 0 }, PRACTICE: { hands: 0, won: 0 }, TOURNAMENT: { hands: 0, won: 0 } },
        tournaments: { played: 0, won: 0, top3: 0 },
        days: new Map(),
        daysPlayed: 0,
        clubJoined: 0,
        achievements: new Map(),
        xpLog: [],
      };
      this.rows.set(userId, r);
    }
    return r;
  }

  /** Users with any progression (leaderboards' LEVEL board). */
  knownUsers(): string[] {
    return [...this.rows.keys()];
  }

  // ------------------------------------------------------------ hand intake --

  onHand(f: UserHandFacts): void {
    const user = this.users.findById(f.userId);
    if (!user) return;
    const r = this.row(f.userId);
    const cash = f.kind === 'CASH' || f.kind === 'PRIVATE';
    r.handsPlayed++;
    if (f.won) r.handsWon++;
    if (f.wentToShowdown) r.showdownsSeen++;
    if (f.showdownWin) r.showdownsWon++;
    if (f.wentAllIn) r.allInsTotal++;
    if (f.allInWon) r.allInsWon++;
    if (f.vpip) r.vpipHands++;
    if (f.pfr) r.pfrHands++;
    r.playersBusted += f.bustedOpponents;
    const mode = r.byMode[f.kind as GameModeKey];
    mode.hands++;
    if (f.won) mode.won++;
    if (cash) {
      if (f.won) r.biggestPotWon = Math.max(r.biggestPotWon, f.potSize);
      if (f.delta > 0) r.chipsWon += f.delta;
      else r.chipsLost -= f.delta;
    }
    if (f.winningHand) {
      r.winsByHand[f.winningHand] = (r.winsByHand[f.winningHand] ?? 0) + 1;
      const rank = handRank(f.winningHand);
      if (!r.bestHand || rank > r.bestHand.rank) r.bestHand = { name: f.winningHand, rank, cards: f.bestFive ?? [], at: f.finishedAt };
    }
    const day = dayKey(f.finishedAt);
    let d = r.days.get(day);
    if (!d) {
      r.days.set(day, (d = { hands: 0, net: 0 }));
      r.daysPlayed++;
      if (r.days.size > DAYS_KEPT) r.days.delete(r.days.keys().next().value!);
    }
    d.hands++;
    if (cash) d.net += f.delta;

    // Event bonus: Royal Flush at a real-chip table.
    if (f.winningHand === 'Royal Flush' && cash) {
      const bonus = this.liveops.royalFlushBonus(f.finishedAt);
      if (bonus) {
        this.wallet.apply({ userId: f.userId, amount: bonus.chips, type: 'EVENT_REWARD', reference: `event:${bonus.eventId}`, idempotencyKey: `event:${bonus.eventId}:royal:${f.userId}:${f.handId}` });
      }
    }

    const mult = this.liveops.xpMultiplier(f.finishedAt);
    const xp = handXp(f, mult);
    this.season.addXp(f.userId, Math.floor((f.isPractice ? 3 : 10) * mult) + (f.won ? Math.floor((f.isPractice ? 3 : 10) * mult) : 0));
    this.addXp(f.userId, xp.hand, 'HAND', false);
    this.addXp(f.userId, xp.win, 'WIN');
  }

  // ------------------------------------------------------------ xp / levels --

  /** Adds XP, pays level-up rewards once per level, then re-checks achievements. */
  addXp(userId: string, amount: number, source: XpSource, check = true): void {
    const user = this.users.findById(userId);
    if (!user) return;
    const r = this.row(userId);
    if (amount > 0) {
      r.xpLog.push({ source, amount, at: this.clock() });
      if (r.xpLog.length > XP_LOG_SIZE) r.xpLog.shift();
      const xp = user.xp + amount;
      const before = Math.max(user.level, 1);
      const after = levelForXp(xp);
      this.users.update(userId, { xp, level: Math.max(before, after) });
      for (let lvl = before + 1; lvl <= after; lvl++) {
        const reward = levelReward(lvl);
        this.wallet.apply({ userId, amount: reward.chips, type: 'LEVEL_UP_REWARD', reference: `level:${lvl}`, idempotencyKey: `levelup:${userId}:${lvl}` });
        for (const c of reward.cosmetics) this.cosmetics.grant(userId, c, 'LEVEL');
        this.tables.notifyUser(userId, ExtraServerEvents.LevelUp, { level: lvl, previousLevel: lvl - 1, xp, reward });
      }
    }
    if (check) this.checkAchievements(userId);
  }

  me(userId: string): ProgressionResponse {
    const user = this.users.findById(userId);
    if (!user) throw new NotFoundException('User not found');
    const r = this.row(userId);
    const level = Math.max(1, user.level);
    const start = xpForLevel(level);
    return {
      level,
      xp: user.xp,
      xpIntoLevel: user.xp - start,
      xpForNext: level >= MAX_LEVEL ? 0 : xpForLevel(level + 1) - start,
      maxLevel: MAX_LEVEL,
      stats: {
        handsPlayed: r.handsPlayed,
        handsWon: r.handsWon,
        biggestPot: r.biggestPotWon,
        showdownsWon: r.showdownsWon,
        allInsWon: r.allInsWon,
        playersBusted: r.playersBusted,
        daysPlayed: r.daysPlayed,
      },
      nextLevelReward: level >= MAX_LEVEL ? { chips: 0, cosmetics: [] } : levelReward(level + 1),
    };
  }

  levels(userId: string): LevelsResponse {
    const user = this.users.findById(userId);
    if (!user) throw new NotFoundException('User not found');
    const level = Math.max(1, user.level);
    const next: LevelStep[] = [];
    for (let l = level + 1; l <= Math.min(MAX_LEVEL, level + 10); l++) {
      next.push({ level: l, xpRequired: xpForLevel(l), xpFromPrevious: xpForLevel(l) - xpForLevel(l - 1), reward: levelReward(l) });
    }
    return { level, xp: user.xp, maxLevel: MAX_LEVEL, next, recentXp: this.row(userId).xpLog.slice().reverse() };
  }

  // ------------------------------------------------------------ stats --------

  recordTournamentResult(userId: string, place: number): void {
    const r = this.row(userId);
    r.tournaments.played++;
    if (place === 1) r.tournaments.won++;
    if (place <= 3) r.tournaments.top3++;
  }

  /** Mine: always. Someone else's: only if their privacy allows it (403 STATS_PRIVATE). */
  detailedStats(userId: string, viewerId: string): DetailedStatsResponse {
    const user = this.users.findById(userId);
    if (!user) throw new NotFoundException('Player not found');
    if (userId !== viewerId && !this.privacy.showStats(userId)) {
      throw new ForbiddenException({ statusCode: 403, error: 'Forbidden', code: 'STATS_PRIVATE', message: 'This player keeps their stats private' });
    }
    const r = this.row(userId);
    const favorite = Object.entries(r.winsByHand).sort((a, b) => b[1] - a[1] || handRank(b[0]) - handRank(a[0]))[0]?.[0] ?? null;
    const today = Date.UTC(new Date(this.clock()).getUTCFullYear(), new Date(this.clock()).getUTCMonth(), new Date(this.clock()).getUTCDate());
    const last30Days: DetailedStatsResponse['last30Days'] = [];
    for (let i = 29; i >= 0; i--) {
      const date = dayKey(today - i * DAY);
      const d = r.days.get(date);
      last30Days.push({ date, hands: d?.hands ?? 0, net: d?.net ?? 0 });
    }
    return {
      userId,
      username: user.username,
      handsPlayed: r.handsPlayed,
      handsWon: r.handsWon,
      winRate: pct(r.handsWon, r.handsPlayed),
      showdownsSeen: r.showdownsSeen,
      showdownsWon: r.showdownsWon,
      biggestPotWon: r.biggestPotWon,
      totalChipsWon: r.chipsWon,
      totalChipsLost: r.chipsLost,
      allInsTotal: r.allInsTotal,
      allInsWon: r.allInsWon,
      vpip: pct(r.vpipHands, r.handsPlayed),
      pfr: pct(r.pfrHands, r.handsPlayed),
      favoriteHand: favorite,
      bestHandEver: r.bestHand ? { name: r.bestHand.name, cards: r.bestHand.cards, at: r.bestHand.at } : null,
      byMode: structuredClone(r.byMode),
      tournaments: { ...r.tournaments },
      last30Days,
    };
  }

  // ------------------------------------------------------------ achievements --

  /** Hook for the clubs module: call when a user joins a club. */
  recordClubJoined(userId: string): void {
    this.row(userId).clubJoined = 1;
    this.checkAchievements(userId);
  }

  private metrics(userId: string): AchievementMetrics {
    const r = this.row(userId);
    return {
      handsPlayed: r.handsPlayed,
      handsWon: r.handsWon,
      showdownsWon: r.showdownsWon,
      allInsWon: r.allInsWon,
      playersBusted: r.playersBusted,
      daysPlayed: r.daysPlayed,
      level: this.users.findById(userId)?.level ?? 1,
      clubJoined: r.clubJoined,
      winsByHand: r.winsByHand,
    };
  }

  checkAchievements(userId: string): void {
    const r = this.row(userId);
    const m = this.metrics(userId);
    for (const a of ACHIEVEMENTS) {
      if (r.achievements.has(a.id) || a.metric(m) < a.target) continue;
      r.achievements.set(a.id, { unlockedAt: this.clock(), claimedAt: null });
      this.tables.notifyUser(userId, ExtraServerEvents.AchievementUnlocked, { achievement: this.achievementView(userId, a.id) });
    }
  }

  private achievementView(userId: string, id: string): AchievementView {
    const a = ACHIEVEMENT_BY_ID.get(id)!;
    const st = this.row(userId).achievements.get(id);
    return {
      id: a.id,
      title: a.title,
      description: a.description,
      target: a.target,
      progress: Math.min(a.target, a.metric(this.metrics(userId))),
      unlocked: !!st,
      unlockedAt: st?.unlockedAt ?? null,
      claimed: !!st?.claimedAt,
      reward: a.reward,
    };
  }

  achievements(userId: string): AchievementView[] {
    return ACHIEVEMENTS.map((a) => this.achievementView(userId, a.id));
  }

  /** % of players (with any progression) who unlocked it, and the rarity tier that implies. */
  unlockRate(id: string): { percent: number; rarity: AchievementRarity } {
    const total = this.rows.size;
    let n = 0;
    for (const r of this.rows.values()) if (r.achievements.has(id)) n++;
    const percent = pct(n, total);
    const rarity: AchievementRarity = percent > 50 ? 'COMMON' : percent > 15 ? 'RARE' : percent > 3 ? 'EPIC' : 'LEGENDARY';
    return { percent, rarity };
  }

  achievementDetail(userId: string, id: string): AchievementDetail {
    const a = ACHIEVEMENT_BY_ID.get(id);
    if (!a) throw new NotFoundException('Achievement not found');
    const next = a.next ? ACHIEVEMENT_BY_ID.get(a.next)! : null;
    const rate = this.unlockRate(id);
    return {
      ...this.achievementView(userId, id),
      category: a.category,
      rarity: rate.rarity,
      unlockedPercent: rate.percent,
      criteria: a.criteria,
      claimedAt: this.row(userId).achievements.get(id)?.claimedAt ?? null,
      next: next ? { id: next.id, title: next.title, target: next.target } : null,
    };
  }

  claimAchievement(userId: string, id: string): ClaimResponse {
    const a = ACHIEVEMENT_BY_ID.get(id);
    if (!a) throw new NotFoundException('Achievement not found');
    this.checkAchievements(userId);
    const st = this.row(userId).achievements.get(id);
    if (!st) throw new BadRequestException({ statusCode: 400, error: 'Bad Request', code: 'ACHIEVEMENT_LOCKED', message: 'Achievement not unlocked yet' });
    const { duplicate } = this.wallet.apply({
      userId,
      amount: a.reward.chips,
      type: 'ACHIEVEMENT_REWARD',
      reference: `achievement:${id}`,
      idempotencyKey: `achievement:${userId}:${id}`,
    });
    if (!duplicate) {
      for (const c of a.reward.cosmetics) this.cosmetics.grant(userId, c, 'ACHIEVEMENT');
      st.claimedAt = this.clock();
      this.addXp(userId, ACHIEVEMENT_CLAIM_XP, 'ACHIEVEMENT');
    }
    return { granted: duplicate ? { chips: 0, cosmetics: [] } : a.reward, duplicate, wallet: this.wallet.getBalance(userId) };
  }
}
