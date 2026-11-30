import { BadRequestException, Controller, HttpCode, Injectable, Module, Post, UseGuards } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { ThrottlerGuard } from '@nestjs/throttler';
import { Subject } from 'rxjs';
import type { DailyClaimResponse } from '../../contracts/progression.contracts.js';
import { UsersModule } from '../users/users.module.js';
import { UsersRepository, type User } from '../users/users.repository.js';
import { WalletModule } from '../wallet/wallet.module.js';
import { WalletService } from '../wallet/wallet.service.js';

/** 7-day login streak: chips paid on day 1..7, then the ladder starts again. */
export const STREAK_LADDER = [1_000, 1_500, 2_000, 2_500, 3_000, 4_000, 7_500] as const;
/** Kept for compatibility: the day-1 amount. */
export const DAILY_REWARD = STREAK_LADDER[0];
export const DAILY_COOLDOWN_MS = 24 * 60 * 60 * 1000;
/** Missing a day resets the streak: the next claim must come within 48 h of the last one. */
export const STREAK_GRACE_MS = 2 * DAILY_COOLDOWN_MS;

export interface DailyStatus {
  available: boolean;
  amount: number;
  nextAt: number | null;
  streakDay: number;
  ladder: number[];
  resetsAt: number | null;
}

@Injectable()
export class RewardsService {
  /** Streak day paid by each user's last claim (1..7). */
  private readonly streak = new Map<string, number>();
  /** Every successful daily claim (progression grants XP for it). */
  readonly claims = new Subject<{ userId: string; streakDay: number; amount: number }>();

  constructor(
    private readonly users: UsersRepository,
    private readonly wallet: WalletService,
  ) {}

  private nextDay(user: User, now: number): number {
    const last = user.lastDailyClaimAt?.getTime();
    const day = this.streak.get(user.id) ?? 0;
    if (!last || !day || now - last >= STREAK_GRACE_MS) return 1;
    return (day % STREAK_LADDER.length) + 1;
  }

  status(user: User, now = Date.now()): DailyStatus {
    const last = user.lastDailyClaimAt?.getTime() ?? null;
    const nextAt = last !== null ? last + DAILY_COOLDOWN_MS : null;
    const streakDay = this.nextDay(user, now);
    return {
      available: !nextAt || nextAt <= now,
      amount: STREAK_LADDER[streakDay - 1],
      nextAt: nextAt && nextAt > now ? nextAt : null,
      streakDay,
      ladder: [...STREAK_LADDER],
      resetsAt: last !== null && streakDay > 1 ? last + STREAK_GRACE_MS : null,
    };
  }

  claimDaily(user: User, now = Date.now()): DailyClaimResponse {
    const fresh = this.users.findById(user.id)!;
    if (!this.status(fresh, now).available) throw new BadRequestException('Daily reward already claimed');
    const streakDay = this.nextDay(fresh, now);
    const amount = STREAK_LADDER[streakDay - 1];
    // One claim per cooldown window, even if two requests race.
    const window = Math.floor(now / DAILY_COOLDOWN_MS);
    const { duplicate } = this.wallet.apply({
      userId: user.id,
      amount,
      type: 'DAILY_REWARD',
      reference: `daily:${window}:day${streakDay}`,
      idempotencyKey: `daily:${user.id}:${window}`,
    });
    if (duplicate) throw new BadRequestException('Daily reward already claimed');
    this.streak.set(user.id, streakDay);
    this.users.update(user.id, { lastDailyClaimAt: new Date(now) });
    this.claims.next({ userId: user.id, streakDay, amount });
    return {
      amount,
      balance: this.wallet.getBalance(user.id).balance,
      streakDay,
      ladder: [...STREAK_LADDER],
      nextAmount: STREAK_LADDER[streakDay % STREAK_LADDER.length],
      nextAt: now + DAILY_COOLDOWN_MS,
    };
  }
}

@Controller('rewards')
export class RewardsController {
  constructor(private readonly rewards: RewardsService) {}

  @Post('daily/claim')
  @HttpCode(200)
  @UseGuards(ThrottlerGuard)
  claim(@CurrentUser() user: User) {
    return this.rewards.claimDaily(user);
  }
}

@Module({
  imports: [UsersModule, WalletModule],
  controllers: [RewardsController],
  providers: [RewardsService],
  exports: [RewardsService],
})
export class RewardsModule {}
