import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { DM_MAX_LENGTH, REPORT_REASONS } from '../../contracts/accounts.contracts.js';
import { UserThrottlerGuard } from '../../common/user-throttler.guard.js';
import type { User } from '../users/users.repository.js';
import { MessagesService } from './messages.service.js';

const target = z.string().trim().min(1).max(64);
const messageId = z.uuid();
const historyQuery = z.object({
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
const sendSchema = z.strictObject({ clientMessageId: z.string().min(1).max(64), text: z.string().trim().min(1).max(DM_MAX_LENGTH) });
const readSchema = z.strictObject({ upTo: z.number().int().nonnegative() });
const reportSchema = z.strictObject({ reason: z.enum(REPORT_REASONS), details: z.string().trim().max(1_000).optional() });

@UseGuards(UserThrottlerGuard)
@Throttle({ default: { limit: 120, ttl: 60_000 } })
@Controller('messages')
export class MessagesController {
  constructor(private readonly messages: MessagesService) {}

  // Static paths before ':userId'.
  @Get('conversations')
  conversations(@CurrentUser() user: User) {
    return this.messages.list(user);
  }

  @Get('unread')
  unread(@CurrentUser() user: User) {
    return { unreadTotal: this.messages.unreadTotal(user.id) };
  }

  @Get(':userId')
  history(@CurrentUser() user: User, @Param('userId', { schema: target }) t: string, @Query({ schema: historyQuery }) q: z.infer<typeof historyQuery>) {
    return this.messages.history(user, t, q.before, q.limit);
  }

  @Post(':userId')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  send(@CurrentUser() user: User, @Param('userId', { schema: target }) t: string, @Body({ schema: sendSchema }) body: z.infer<typeof sendSchema>) {
    return this.messages.send(user, t, body.clientMessageId, body.text);
  }

  @Post(':userId/read')
  @HttpCode(200)
  read(@CurrentUser() user: User, @Param('userId', { schema: target }) t: string, @Body({ schema: readSchema }) body: z.infer<typeof readSchema>) {
    return this.messages.markRead(user, t, body.upTo);
  }

  @Delete(':userId/:messageId')
  @HttpCode(204)
  delete(@CurrentUser() user: User, @Param('userId', { schema: target }) t: string, @Param('messageId', { schema: messageId }) id: string) {
    this.messages.delete(user, t, id);
  }

  @Post(':userId/:messageId/report')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  report(
    @CurrentUser() user: User,
    @Param('userId', { schema: target }) t: string,
    @Param('messageId', { schema: messageId }) id: string,
    @Body({ schema: reportSchema }) body: z.infer<typeof reportSchema>,
  ) {
    return this.messages.report(user, t, id, body);
  }
}
