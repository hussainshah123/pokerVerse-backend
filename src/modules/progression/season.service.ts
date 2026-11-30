import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import type {
  ClaimResponse,
  RewardBundle,
  SeasonResponse,
  SeasonTierView,
  SeasonTrack,
} from '../../contracts/progression.contracts.js';
import { ExtraServerEvents } from '../../contracts/progression.contracts.js';
import { CosmeticsService } from '../cosmetics/cosmetics.service.js';
import { PurchasesService } from '../purchases/purchases.service.js';
import { TablesService } from '../tables/tables.service.js';
import { WalletService } from '../wallet/wallet.service.js';

export const SEASON_TIERS = 30;
export const SEASON_XP_PER_TIER = 600;
const WEEK = 7 * 24 * 60 * 60 * 1000;
export const SEASON_LENGTH_MS = 8 * WEEK;
/** Season 1 starts Monday 2026-01-05 00:00 UTC; seasons roll every 8 weeks. */
export const SEASON_EPOCH = Date.UTC(2026, 0, 5);
const SEASON_NAMES = ['Neon Nights', 'High Tide', 'Golden Hour', 'Royal Court', 'Midnight Run', 'Aces Wild'];

const FREE_COSMETICS: Record<number, string> = { 10: 'emotes_season', 20: 'chip_royal_purple', 30: 'frame_season_neon' };
const PREMIUM_COSMETICS: Record<number, string> = { 5: 'felt_season_neon', 15: 'cardback_season_neon', 30: 'avatar_tiger' };

export interface SeasonConfig {
  id: string;
  name: string;
  startsAt: number;
  endsAt: number;
}

export function seasonAt(now: number): SeasonConfig {
  const n = Math.max(0, Math.floor((now - SEASON_EPOCH) / SEASON_LENGTH_MS));
  const startsAt = SEASON_EPOCH + n * SEASON_LENGTH_MS;
  return { id: `S${n + 1}`, name: `Season ${n + 1}: ${SEASON_NAMES[n % SEASON_NAMES.length]}`, startsAt, endsAt: startsAt + SEASON_LENGTH_MS };
}

export function tierReward(tier: number, track: SeasonTrack): RewardBundle {
  if (track === 'FREE') return { chips: 500 + 50 * tier, cosmetics: FREE_COSMETICS[tier] ? [FREE_COSMETICS[tier]] : [] };
  return { chips: 1_000 + 100 * tier, cosmetics: PREMIUM_COSMETICS[tier] ? [PREMIUM_COSMETICS[tier]] : [] };
}

/**
 * One active season pass at a time. Season XP comes from hands and mission
 * claims; each tier pays a free reward and a premium reward (premium = active
 * VIP, no separate purchase). Claims are idempotent per tier and track.
 */
@Injectable()
export class SeasonService {
  private readonly progress = new Map<string, { xp: number; claimed: Set<string> }>();
  clock: () => number = () => Date.now();

  constructor(
    private readonly wallet: WalletService,
    private readonly purchases: PurchasesService,
    private readonly cosmetics: CosmeticsService,
    private readonly tables: TablesService,
  ) {}

  current(): SeasonConfig {
    return seasonAt(this.clock());
  }

  private row(userId: string, seasonId: string) {
    const key = `${seasonId}:${userId}`;
    let r = this.progress.get(key);
    if (!r) this.progress.set(key, (r = { xp: 0, claimed: new Set() }));
    return r;
  }

  tierFor(xp: number): number {
    return Math.min(SEASON_TIERS, Math.floor(xp / SEASON_XP_PER_TIER));
  }

  addXp(userId: string, amount: number): void {
    if (amount <= 0) return;
    const s = this.current();
    const r = this.row(userId, s.id);
    const before = this.tierFor(r.xp);
    r.xp += Math.floor(amount);
    const after = this.tierFor(r.xp);
    for (let t = before + 1; t <= after; t++) this.tables.notifyUser(userId, ExtraServerEvents.SeasonTierReached, { seasonId: s.id, tier: t });
  }

  view(userId: string): SeasonResponse {
    const s = this.current();
    const r = this.row(userId, s.id);
    const tier = this.tierFor(r.xp);
    const premium = this.purchases.vipStatus(userId).active;
    const tiers: SeasonTierView[] = [];
    for (let t = 1; t <= SEASON_TIERS; t++) {
      const freeClaimed = r.claimed.has(`FREE:${t}`);
      const premClaimed = r.claimed.has(`PREMIUM:${t}`);
      tiers.push({
        tier: t,
        xpRequired: t * SEASON_XP_PER_TIER,
        free: { reward: tierReward(t, 'FREE'), claimed: freeClaimed, claimable: t <= tier && !freeClaimed },
        premium: { reward: tierReward(t, 'PREMIUM'), claimed: premClaimed, claimable: premium && t <= tier && !premClaimed },
      });
    }
    return { seasonId: s.id, name: s.name, startsAt: s.startsAt, endsAt: s.endsAt, xp: r.xp, tier, maxTier: SEASON_TIERS, premiumUnlocked: premium, tiers };
  }

  claim(userId: string, tier: number, track: SeasonTrack): ClaimResponse {
    const s = this.current();
    const r = this.row(userId, s.id);
    if (!Number.isInteger(tier) || tier < 1 || tier > SEASON_TIERS) throw new BadRequestException('Unknown tier');
    if (tier > this.tierFor(r.xp)) throw new BadRequestException({ statusCode: 400, error: 'Bad Request', code: 'TIER_LOCKED', message: 'Tier not reached yet' });
    if (track === 'PREMIUM' && !this.purchases.vipStatus(userId).active) {
      throw new ForbiddenException({ statusCode: 403, error: 'Forbidden', code: 'VIP_REQUIRED', message: 'Premium track requires an active VIP subscription' });
    }
    const reward = tierReward(tier, track);
    const key = `season:${userId}:${s.id}:${track}:${tier}`;
    const { duplicate } = this.wallet.apply({ userId, amount: reward.chips, type: 'SEASON_REWARD', reference: `season:${s.id}:${track}:${tier}`, idempotencyKey: key });
    for (const c of reward.cosmetics) this.cosmetics.grant(userId, c, 'SEASON');
    r.claimed.add(`${track}:${tier}`);
    return { granted: duplicate ? { chips: 0, cosmetics: [] } : reward, duplicate, wallet: this.wallet.getBalance(userId) };
  }
}
