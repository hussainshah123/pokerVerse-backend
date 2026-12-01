import { Body, Controller, Get, HttpCode, Module, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { CLIENT_ANALYTICS_EVENTS } from '../../contracts/progression.contracts.js';
import { AdminCoreModule } from '../admin/core/admin-core.module.js';
import { AdminController, RequirePermission } from '../admin/core/admin-auth.guard.js';
import { UserThrottlerGuard } from '../ops/user-throttler.guard.js';
import { TablesModule } from '../tables/tables.module.js';
import type { User } from '../users/users.repository.js';
import { WalletModule } from '../wallet/wallet.module.js';
import { AnalyticsService } from './analytics.service.js';

const propValue = z.union([z.string().max(100), z.number().finite(), z.boolean()]);
const batchSchema = z.strictObject({
  events: z
    .array(
      z.strictObject({
        name: z.enum(CLIENT_ANALYTICS_EVENTS),
        ts: z.number().int().nonnegative().optional(),
        props: z.record(z.string().max(32), propValue).refine((p) => Object.keys(p).length <= 20, 'At most 20 props').optional(),
      }),
    )
    .min(1)
    .max(50),
});
const summaryQuery = z.strictObject({ days: z.coerce.number().int().min(1).max(90).default(7) });

@Controller('analytics')
export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsService) {}

  @Post('events')
  @HttpCode(202)
  @UseGuards(UserThrottlerGuard)
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  ingest(@CurrentUser() user: User, @Body({ schema: batchSchema }) body: z.infer<typeof batchSchema>) {
    return { accepted: this.analytics.ingest(user.id, body.events) };
  }
}

@AdminController('analytics')
@RequirePermission('analytics.read')
export class AnalyticsAdminController {
  constructor(private readonly analytics: AnalyticsService) {}

  @Get('summary')
  summary(@Query({ schema: summaryQuery }) q: z.infer<typeof summaryQuery>) {
    return this.analytics.summary(q.days);
  }
}

@Module({
  imports: [TablesModule, WalletModule, AdminCoreModule],
  controllers: [AnalyticsController, AnalyticsAdminController],
  providers: [AnalyticsService],
  exports: [AnalyticsService],
})
export class AnalyticsModule {}
