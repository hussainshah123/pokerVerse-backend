import { Body, Controller, Get, Headers, HttpCode, Module, Param, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser, Public } from '@nestjs/authentication';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { z } from 'zod';
import { AuthModule } from '../auth/auth.module.js';
import { AdminCoreModule } from '../admin/core/admin-core.module.js';
import { AdminController, auditActor, CurrentAdmin, RequirePermission, type AdminPrincipal } from '../admin/core/admin-auth.guard.js';
import { chatViolations } from '../../common/chat-violations.js';
import { paginate, pageQuery } from '../admin/core/pagination.js';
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

const violationsQuery = z.strictObject({ ...pageQuery, channel: z.enum(['TABLE', 'CLUB', 'DM']).optional(), userId: z.string().max(64).optional() });

/**
 * Moderator console API (admin RBAC). With the x-admin-key break-glass, the
 * audit actor is `mod:<x-moderator>` when that header is sent.
 */
@AdminController('moderation')
@RequirePermission('moderation.read')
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
  @RequirePermission('moderation.act')
  resolve(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('userId', { schema: id }) userId: string,
    @Body({ schema: resolveSchema }) body: z.infer<typeof resolveSchema>,
    @Headers('x-moderator') mod?: string,
  ) {
    return this.moderation.resolve(userId, body, actorOf(admin, mod));
  }

  @Post('users/:userId/unsuspend')
  @HttpCode(200)
  @RequirePermission('moderation.act')
  unsuspend(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('userId', { schema: id }) userId: string,
    @Body({ schema: unsuspendSchema }) body: z.infer<typeof unsuspendSchema>,
    @Headers('x-moderator') mod?: string,
  ) {
    return this.moderation.unsuspend(userId, body.note, actorOf(admin, mod));
  }

  @Get('appeals')
  appeals(@Query({ schema: appealsQuery }) q: z.infer<typeof appealsQuery>) {
    return { appeals: this.moderation.appeals(q.status) };
  }

  @Post('appeals/:appealId/decide')
  @HttpCode(200)
  @RequirePermission('moderation.act')
  decide(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('appealId', { schema: id }) appealId: string,
    @Body({ schema: decideSchema }) body: z.infer<typeof decideSchema>,
    @Headers('x-moderator') mod?: string,
  ) {
    return this.moderation.decideAppeal(appealId, body, actorOf(admin, mod));
  }

  @Get('audit')
  audit() {
    return { entries: this.moderation.auditLog() };
  }

  /** Messages the chat filter masked (table, club, DM), newest first. */
  @Get('chat-violations')
  violations(@Query({ schema: violationsQuery }) q: z.infer<typeof violationsQuery>) {
    const all = chatViolations.list().filter((v) => (!q.channel || v.channel === q.channel) && (!q.userId || v.userId === q.userId));
    const page = paginate(all, q.limit, q.cursor, (v) => v.id);
    return { ...page, items: page.items.map((v) => ({ ...v, username: this.moderation.usernameOf(v.userId) })) };
  }
}

/** Admin email; for the break-glass key, `mod:<x-moderator>` (legacy console label) when given. */
function actorOf(admin: AdminPrincipal, header?: string) {
  const actor = auditActor(admin);
  if (!admin.breakGlass) return actor;
  const clean = (header ?? '').replace(/[^\w .@-]/g, '').slice(0, 40).trim();
  return { ...actor, email: clean ? `mod:${clean}` : actor.email };
}

@Module({
  imports: [UsersModule, SocialModule, AuthModule, RealtimeModule, AdminCoreModule],
  controllers: [AppealsController, MyReportsController, ModerationAdminController],
  providers: [ModerationService],
  exports: [ModerationService],
})
export class ModerationModule {}
