import { Body, Controller, Get, HttpCode, Module, Param, Post, UseGuards } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { z } from 'zod';
import { CosmeticsModule } from '../cosmetics/cosmetics.module.js';
import { LiveOpsModule } from '../liveops/liveops.module.js';
import { UserThrottlerGuard } from '../ops/user-throttler.guard.js';
import { PurchasesModule } from '../purchases/purchases.module.js';
import { RewardsModule } from '../rewards/rewards.module.js';
import { TablesModule } from '../tables/tables.module.js';
import { UsersModule } from '../users/users.module.js';
import type { User } from '../users/users.repository.js';
import { WalletModule } from '../wallet/wallet.module.js';
import { SocialModule } from '../social/social.module.js';
import { PrivacyHooks } from './privacy-hooks.js';
import { ProgressionService } from './progression.service.js';
import { SeasonService } from './season.service.js';

const achievementId = z.string().regex(/^[A-Z0-9_]{1,40}$/);
const userId = z.string().min(1).max(64);
const seasonClaimSchema = z.strictObject({ tier: z.number().int().min(1).max(30), track: z.enum(['FREE', 'PREMIUM']) });

@Controller('progression')
export class ProgressionController {
  constructor(private readonly progression: ProgressionService) {}

  @Get('me')
  me(@CurrentUser() user: User) {
    return this.progression.me(user.id);
  }

  @Get('levels')
  levels(@CurrentUser() user: User) {
    return this.progression.levels(user.id);
  }

  @Get('stats')
  stats(@CurrentUser() user: User) {
    return this.progression.detailedStats(user.id, user.id);
  }

  @Get('achievements')
  achievements(@CurrentUser() user: User) {
    return { items: this.progression.achievements(user.id) };
  }

  @Get('achievements/:id')
  achievement(@CurrentUser() user: User, @Param('id', { schema: achievementId }) id: string) {
    return this.progression.achievementDetail(user.id, id);
  }

  @Post('achievements/:id/claim')
  @HttpCode(200)
  @UseGuards(UserThrottlerGuard)
  claim(@CurrentUser() user: User, @Param('id', { schema: achievementId }) id: string) {
    return this.progression.claimAchievement(user.id, id);
  }
}

@Controller('players')
export class PlayerStatsController {
  constructor(private readonly progression: ProgressionService) {}

  @Get(':userId/stats')
  stats(@CurrentUser() user: User, @Param('userId', { schema: userId }) id: string) {
    return this.progression.detailedStats(id, user.id);
  }
}

@Controller('season')
export class SeasonController {
  constructor(private readonly season: SeasonService) {}

  @Get()
  get(@CurrentUser() user: User) {
    return this.season.view(user.id);
  }

  @Post('claim')
  @HttpCode(200)
  @UseGuards(UserThrottlerGuard)
  claim(@CurrentUser() user: User, @Body({ schema: seasonClaimSchema }) body: z.infer<typeof seasonClaimSchema>) {
    return this.season.claim(user.id, body.tier, body.track);
  }
}

@Module({
  imports: [UsersModule, WalletModule, TablesModule, CosmeticsModule, PurchasesModule, LiveOpsModule, RewardsModule, SocialModule],
  controllers: [ProgressionController, PlayerStatsController, SeasonController],
  providers: [ProgressionService, SeasonService, PrivacyHooks],
  exports: [ProgressionService, SeasonService, PrivacyHooks],
})
export class ProgressionModule {}
