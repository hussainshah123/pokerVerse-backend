import { BadRequestException, ForbiddenException, Injectable, NotFoundException, type OnModuleInit } from '@nestjs/common';
import {
  ExtraServerEvents,
  type ClaimResponse,
  type MissionsResponse,
  type MissionView,
} from '../../contracts/progression.contracts.js';
import { AnalyticsService } from '../analytics/analytics.service.js';
import { CosmeticsService } from '../cosmetics/cosmetics.service.js';
import { LiveOpsService } from '../liveops/liveops.module.js';
import { ProgressionService } from '../progression/progression.service.js';
import { SeasonService } from '../progression/season.service.js';
import { PurchasesService } from '../purchases/purchases.service.js';
import { factsFor, type UserHandFacts } from '../tables/hand-facts.js';
import { TablesService } from '../tables/tables.service.js';
import { WalletService } from '../wallet/wallet.service.js';
import {
  DAILY_COUNT,
  DAILY_POOL,
  dailyEnd,
  dailyKey,
  rotate,
  WEEKLY_COUNT,
  WEEKLY_POOL,
  weeklyEnd,
  weeklyKey,
  type MissionTemplate,
} from './missions.catalog.js';

interface Slot {
  template: MissionTemplate;
  instanceId: string;
  vipOnly: boolean;
  endsAt: number;
}

/**
 * Daily (3, +1 for VIP) and weekly (3) missions, rotated deterministically per
 * user and UTC day / ISO week. Progress comes from finished hands; rewards are
 * claimed once (`mission:<user>:<instanceId>`).
 */
@Injectable()
export class MissionsService implements OnModuleInit {
  /** userId -> instanceId -> progress (only current periods are kept). */
  private readonly progress = new Map<string, Map<string, number>>();
  private readonly claimed = new Set<string>();
  clock: () => number = () => Date.now();

  constructor(
    private readonly tables: TablesService,
    private readonly wallet: WalletService,
    private readonly purchases: PurchasesService,
    private readonly cosmetics: CosmeticsService,
    private readonly liveops: LiveOpsService,
    private readonly progression: ProgressionService,
    private readonly season: SeasonService,
    private readonly analytics: AnalyticsService,
  ) {}

  onModuleInit(): void {
    this.tables.onHandFinished((hand) => {
      for (const f of factsFor(hand)) this.onHand(f);
    });
  }

  /** Account deleted. */
  forgetUser(userId: string): void {
    this.progress.delete(userId);
    for (const k of this.claimed) if (k.startsWith(`${userId}:`)) this.claimed.delete(k);
  }

  /** Current missions, the VIP extra one included (hidden from non-VIPs by the caller). */
  private slots(userId: string, now: number): Slot[] {
    const d = dailyKey(now);
    const w = weeklyKey(now);
    const daily = rotate(DAILY_POOL, userId, d, DAILY_COUNT + 1).map((t, i) => ({ template: t, instanceId: `${d}:${t.id}`, vipOnly: i === DAILY_COUNT, endsAt: dailyEnd(now) }));
    const weekly = rotate(WEEKLY_POOL, userId, w, WEEKLY_COUNT).map((t) => ({ template: t, instanceId: `${w}:${t.id}`, vipOnly: false, endsAt: weeklyEnd(now) }));
    return [...daily, ...weekly];
  }

  private progressMap(userId: string, now: number): Map<string, number> {
    let m = this.progress.get(userId);
    if (!m) this.progress.set(userId, (m = new Map()));
    const d = dailyKey(now);
    const w = weeklyKey(now);
    for (const k of m.keys()) if (!k.startsWith(`${d}:`) && !k.startsWith(`${w}:`)) m.delete(k); // period reset
    return m;
  }

  onHand(f: UserHandFacts): void {
    const now = f.finishedAt;
    const vip = this.purchases.vipStatus(f.userId).active;
    const m = this.progressMap(f.userId, now);
    for (const s of this.slots(f.userId, now)) {
      const inc = s.template.progress(f);
      if (!inc) continue;
      const before = m.get(s.instanceId) ?? 0;
      if (before >= s.template.target) continue;
      const after = Math.min(s.template.target, before + inc);
      m.set(s.instanceId, after);
      if (after >= s.template.target && (!s.vipOnly || vip)) {
        this.tables.notifyUser(f.userId, ExtraServerEvents.MissionCompleted, { mission: this.view(f.userId, s, now) });
      }
    }
  }

  private view(userId: string, s: Slot, now: number): MissionView {
    const progress = this.progressMap(userId, now).get(s.instanceId) ?? 0;
    const t = s.template;
    return {
      instanceId: s.instanceId,
      templateId: t.id,
      period: t.period,
      title: t.title,
      description: t.description,
      target: t.target,
      progress,
      completed: progress >= t.target,
      claimed: this.claimed.has(`${userId}:${s.instanceId}`),
      reward: { chips: Math.floor(t.chips * this.liveops.missionChipMultiplier(now)), cosmetics: t.cosmetics ?? [] },
      seasonXp: t.seasonXp,
      vipOnly: s.vipOnly,
      endsAt: s.endsAt,
    };
  }

  list(userId: string): MissionsResponse {
    const now = this.clock();
    const vip = this.purchases.vipStatus(userId).active;
    const views = this.slots(userId, now)
      .filter((s) => !s.vipOnly || vip)
      .map((s) => this.view(userId, s, now));
    return {
      daily: views.filter((v) => v.period === 'DAILY'),
      weekly: views.filter((v) => v.period === 'WEEKLY'),
      dailyResetsAt: dailyEnd(now),
      weeklyResetsAt: weeklyEnd(now),
      vip,
    };
  }

  claim(userId: string, instanceId: string): ClaimResponse {
    const now = this.clock();
    const slot = this.slots(userId, now).find((s) => s.instanceId === instanceId);
    if (!slot) throw new NotFoundException('Mission not found or expired');
    if (slot.vipOnly && !this.purchases.vipStatus(userId).active) {
      throw new ForbiddenException({ statusCode: 403, error: 'Forbidden', code: 'VIP_REQUIRED', message: 'VIP mission' });
    }
    const v = this.view(userId, slot, now);
    const key = `mission:${userId}:${instanceId}`;
    if (!v.completed && !this.wallet.hasKey(key)) {
      throw new BadRequestException({ statusCode: 400, error: 'Bad Request', code: 'MISSION_INCOMPLETE', message: 'Mission not completed yet' });
    }
    const { duplicate } = this.wallet.apply({ userId, amount: v.reward.chips, type: 'MISSION_REWARD', reference: `mission:${instanceId}`, idempotencyKey: key });
    this.claimed.add(`${userId}:${instanceId}`);
    if (!duplicate) {
      for (const c of v.reward.cosmetics) this.cosmetics.grant(userId, c, 'MISSION');
      this.season.addXp(userId, slot.template.seasonXp);
      this.progression.addXp(userId, slot.template.xp, 'MISSION');
      this.analytics.track('mission_claim', userId, { period: slot.template.period, template: slot.template.id });
    }
    return { granted: duplicate ? { chips: 0, cosmetics: [] } : v.reward, duplicate, wallet: this.wallet.getBalance(userId) };
  }
}
