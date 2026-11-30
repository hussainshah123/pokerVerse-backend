import { Controller, Get, HttpCode, Module, Param, Post, UseGuards } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { z } from 'zod';
import { AnalyticsModule } from '../analytics/analytics.module.js';
import { CosmeticsModule } from '../cosmetics/cosmetics.module.js';
import { LiveOpsModule } from '../liveops/liveops.module.js';
import { UserThrottlerGuard } from '../ops/user-throttler.guard.js';
import { ProgressionModule } from '../progression/progression.module.js';
import { PurchasesModule } from '../purchases/purchases.module.js';
import { TablesModule } from '../tables/tables.module.js';
import type { User } from '../users/users.repository.js';
import { WalletModule } from '../wallet/wallet.module.js';
import { MissionsService } from './missions.service.js';

const instanceId = z.string().regex(/^[DW][0-9-]{7,10}:[A-Z0-9_]{1,40}$/);

@Controller('missions')
export class MissionsController {
  constructor(private readonly missions: MissionsService) {}

  @Get()
  list(@CurrentUser() user: User) {
    return this.missions.list(user.id);
  }

  @Post(':instanceId/claim')
  @HttpCode(200)
  @UseGuards(UserThrottlerGuard)
  claim(@CurrentUser() user: User, @Param('instanceId', { schema: instanceId }) id: string) {
    return this.missions.claim(user.id, id);
  }
}

@Module({
  imports: [TablesModule, WalletModule, PurchasesModule, CosmeticsModule, LiveOpsModule, ProgressionModule, AnalyticsModule],
  controllers: [MissionsController],
  providers: [MissionsService],
  exports: [MissionsService],
})
export class MissionsModule {}
