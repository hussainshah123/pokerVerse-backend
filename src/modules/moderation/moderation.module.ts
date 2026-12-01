import { Body, Controller, Get, Headers, HttpCode, Module, Param, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser, Public } from '@nestjs/authentication';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { z } from 'zod';
import { AuthModule } from '../auth/auth.module.js';
import { AdminKeyGuard } from '../ops/admin-key.guard.js';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { SocialModule } from '../social/social.module.js';
import { UsersModule } from '../users/users.module.js';
import type { User } from '../users/users.repository.js';
import { ModerationService } from './moderation.service.js';

const categories = z.enum(['CHEATING', 'COLLUSION', 'ABUSIVE_CHAT', 'BAD_NAME', 'SPAM', 'FRAUD', 'OTHER']);
const appealSchema = z.strictObject({ appealToken: z.string().min(10).max(128), message: z.string().trim().min(20).max(1000) });
const tokenQuery = z.object({ appealToken: z.string().min(10).max(128) });
const resolveSchema = z.strictObject({
  action: z.enum(['DISMISS', 'WARN', 'SUSPEND', 'BAN']),
  category: categories,
  reason: z.string().trim().min(5).max(500).optional(),
  durationHours: z.number().int().min(1).max(90 * 24).optional(),
  note: z.string().max(1000).optional(),
  reportIds: z.array(z.string().max(64)).max(200).optional(),
});
const unsuspendSchema = z.strictObject({ note: z.string().trim().max(500).default('') });
const decideSchema = z.strictObject({ decision: z.enum(['UPHOLD', 'OVERTURN']), response: z.string().trim().min(5).max(1000) });
const appealsQuery = z.object({ status: z.enum(['PENDING', 'UPHELD', 'OVERTURNED']).optional() });
const id = z.string().min(1).max(64);

/** Signed-out suspended players: file and track their one appeal. */
@Public()
@UseGuards(ThrottlerGuard)
@Controller('moderation/appeals')
export class AppealsController {
  constructor(private readonly moderation: ModerationService) {}

  @Post()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  create(@Body({ schema: appealSchema }) body: z.infer<typeof appealSchema>) {
    return this.moderation.createAppeal(body.appealToken, body.message);
  }

  @Get('status')
  status(@Query({ schema: tokenQuery }) q: z.infer<typeof tokenQuery>) {
    return this.moderation.appealStatus(q.appealToken);
  }
}

@Controller('reports')
export class MyReportsController {
  constructor(private readonly moderation: ModerationService) {}

  @Get('mine')
  mine(@CurrentUser() user: User) {
    return { reports: this.moderation.myReports(user) };
  }
}

/** Moderator console API (x-admin-key). The actor label comes from x-moderator (free text, for the audit log). */
@Public()
@UseGuards(AdminKeyGuard)
@Controller('admin/moderation')
export class ModerationAdminController {
  constructor(private readonly moderation: ModerationService) {}

  @Get('queue')
  queue() {
    return { items: this.moderation.queue() };
  }

  @Get('users/:userId')
  userCase(@Param('userId', { schema: id }) userId: string) {
    return this.moderation.userCase(userId);
  }

  @Post('users/:userId/resolve')
  @HttpCode(200)
  resolve(@Param('userId', { schema: id }) userId: string, @Body({ schema: resolveSchema }) body: z.infer<typeof resolveSchema>, @Headers('x-moderator') mod?: string) {
    return this.moderation.resolve(userId, body, actorOf(mod));
  }

  @Post('users/:userId/unsuspend')
  @HttpCode(200)
  unsuspend(@Param('userId', { schema: id }) userId: string, @Body({ schema: unsuspendSchema }) body: z.infer<typeof unsuspendSchema>, @Headers('x-moderator') mod?: string) {
    return this.moderation.unsuspend(userId, body.note, actorOf(mod));
  }

  @Get('appeals')
  appeals(@Query({ schema: appealsQuery }) q: z.infer<typeof appealsQuery>) {
    return { appeals: this.moderation.appeals(q.status) };
  }

  @Post('appeals/:appealId/decide')
  @HttpCode(200)
  decide(@Param('appealId', { schema: id }) appealId: string, @Body({ schema: decideSchema }) body: z.infer<typeof decideSchema>, @Headers('x-moderator') mod?: string) {
    return this.moderation.decideAppeal(appealId, body, actorOf(mod));
  }

  @Get('audit')
  audit() {
    return { entries: this.moderation.auditLog() };
  }
}

function actorOf(header?: string): string {
  const clean = (header ?? '').replace(/[^\w .@-]/g, '').slice(0, 40).trim();
  return clean ? `mod:${clean}` : 'mod:admin';
}

@Module({
  imports: [UsersModule, SocialModule, AuthModule, RealtimeModule],
  controllers: [AppealsController, MyReportsController, ModerationAdminController],
  providers: [ModerationService],
  exports: [ModerationService],
})
export class ModerationModule {}
