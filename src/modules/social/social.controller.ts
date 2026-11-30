import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, UseGuards } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { REPORT_REASONS } from '../../contracts/accounts.contracts.js';
import { UserThrottlerGuard } from '../../common/user-throttler.guard.js';
import type { User } from '../users/users.repository.js';
import { ReportsService } from './reports.service.js';
import { SocialService } from './social.service.js';

const target = z.string().trim().min(1).max(64);
const requestId = z.uuid();
const sendSchema = z.strictObject({ target });
const reportSchema = z.strictObject({
  targetUserId: target,
  reason: z.enum(REPORT_REASONS),
  details: z.string().trim().max(1_000).optional(),
  tableId: z.string().max(64).optional(),
  handId: z.string().max(64).optional(),
});

@UseGuards(UserThrottlerGuard)
@Throttle({ default: { limit: 60, ttl: 60_000 } })
@Controller('social')
export class SocialController {
  constructor(private readonly social: SocialService) {}

  @Get('friends')
  friends(@CurrentUser() user: User) {
    return this.social.friends(user);
  }

  @Post('friends/requests')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  send(@CurrentUser() user: User, @Body({ schema: sendSchema }) body: z.infer<typeof sendSchema>) {
    return this.social.sendRequest(user, body.target);
  }

  @Post('friends/requests/:id/accept')
  @HttpCode(200)
  accept(@CurrentUser() user: User, @Param('id', { schema: requestId }) id: string) {
    return this.social.accept(user, id);
  }

  @Post('friends/requests/:id/decline')
  @HttpCode(204)
  decline(@CurrentUser() user: User, @Param('id', { schema: requestId }) id: string) {
    this.social.decline(user, id);
  }

  @Delete('friends/requests/:id')
  @HttpCode(204)
  cancel(@CurrentUser() user: User, @Param('id', { schema: requestId }) id: string) {
    this.social.cancel(user, id);
  }

  @Delete('friends/:target')
  @HttpCode(204)
  remove(@CurrentUser() user: User, @Param('target', { schema: target }) t: string) {
    this.social.removeFriend(user, t);
  }

  @Get('blocks')
  blocks(@CurrentUser() user: User) {
    return this.social.blocks(user);
  }

  @Put('blocks/:target')
  @HttpCode(204)
  block(@CurrentUser() user: User, @Param('target', { schema: target }) t: string) {
    this.social.block(user, t);
  }

  @Delete('blocks/:target')
  @HttpCode(204)
  unblock(@CurrentUser() user: User, @Param('target', { schema: target }) t: string) {
    this.social.unblock(user, t);
  }

  @Get('follows')
  follows(@CurrentUser() user: User) {
    return this.social.follows(user);
  }

  @Put('follows/:target')
  @HttpCode(204)
  follow(@CurrentUser() user: User, @Param('target', { schema: target }) t: string) {
    this.social.follow(user, t);
  }

  @Delete('follows/:target')
  @HttpCode(204)
  unfollow(@CurrentUser() user: User, @Param('target', { schema: target }) t: string) {
    this.social.unfollow(user, t);
  }
}

@UseGuards(UserThrottlerGuard)
@Controller('reports')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Post()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  create(@CurrentUser() user: User, @Body({ schema: reportSchema }) body: z.infer<typeof reportSchema>) {
    return this.reports.create(user, body);
  }
}
