import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, UseGuards } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { CLUB_CHAT_MAX_LENGTH, CLUB_ICONS, CLUB_ROLES } from '../../contracts/accounts.contracts.js';
import { UserThrottlerGuard } from '../../common/user-throttler.guard.js';
import type { User } from '../users/users.repository.js';
import { ClubChatService, MAX_MUTE_MINUTES } from './club-chat.service.js';
import { ClubsService } from './clubs.service.js';

const clubId = z.uuid();
const member = z.string().trim().min(1).max(64);
const description = z.string().trim().max(280);
const createSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(3)
    .max(24)
    .regex(/^[A-Za-z0-9 _'-]+$/, 'Letters, digits, spaces, _ - and \' only'),
  tag: z
    .string()
    .trim()
    .min(2)
    .max(5)
    .regex(/^[A-Za-z0-9]+$/, 'Letters and digits only'),
  description: description.optional(),
  icon: z.enum(CLUB_ICONS),
  visibility: z.enum(['PUBLIC', 'PRIVATE']),
  requestId: z.string().min(1).max(64).optional(),
});
const updateSchema = z
  .strictObject({ description: description.optional(), icon: z.enum(CLUB_ICONS).optional(), visibility: z.enum(['PUBLIC', 'PRIVATE']).optional() })
  .refine((o) => Object.values(o).some((v) => v !== undefined), 'Nothing to update');
const searchQuery = z.strictObject({ q: z.string().trim().max(32).optional(), limit: z.coerce.number().int().min(1).max(50).default(20) });
const roleSchema = z.strictObject({ role: z.enum(CLUB_ROLES) });
const membersQuery = z.strictObject({ sort: z.enum(['role', 'online', 'activity']).default('role'), q: z.string().trim().max(32).optional() });
const chatQuery = z.object({ before: z.coerce.number().int().positive().optional(), limit: z.coerce.number().int().min(1).max(100).default(50) });
const chatSchema = z.strictObject({ clientMessageId: z.string().min(1).max(64), text: z.string().trim().min(1).max(CLUB_CHAT_MAX_LENGTH) });
const pinSchema = z.strictObject({ messageId: z.uuid().nullable() });
const muteSchema = z.strictObject({ minutes: z.number().int().min(1).max(MAX_MUTE_MINUTES) });

@UseGuards(UserThrottlerGuard)
@Throttle({ default: { limit: 60, ttl: 60_000 } })
@Controller('clubs')
export class ClubsController {
  constructor(
    private readonly clubs: ClubsService,
    private readonly chat: ClubChatService,
  ) {}

  // Static paths before ':id'.
  @Get()
  search(@Query({ schema: searchQuery }) q: z.infer<typeof searchQuery>) {
    return { clubs: this.clubs.search(q.q, q.limit) };
  }

  @Get('mine')
  mine(@CurrentUser() user: User) {
    const badge = this.clubs.badgeOf(user.id);
    return { club: badge ? this.clubs.detail(user, badge.clubId) : null };
  }

  @Get('leaderboard')
  globalLeaderboard(@Query({ schema: searchQuery }) q: z.infer<typeof searchQuery>) {
    return this.clubs.clubsLeaderboard(q.limit);
  }

  @Post()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  create(@CurrentUser() user: User, @Body({ schema: createSchema }) body: z.infer<typeof createSchema>) {
    return this.clubs.create(user, body);
  }

  @Get(':id')
  detail(@CurrentUser() user: User, @Param('id', { schema: clubId }) id: string) {
    return this.clubs.detail(user, id);
  }

  @Patch(':id')
  update(@CurrentUser() user: User, @Param('id', { schema: clubId }) id: string, @Body({ schema: updateSchema }) body: z.infer<typeof updateSchema>) {
    return this.clubs.update(user, id, body);
  }

  /** OWNER only. */
  @Delete(':id')
  @HttpCode(204)
  remove(@CurrentUser() user: User, @Param('id', { schema: clubId }) id: string) {
    this.clubs.deleteClub(user, id);
  }

  @Get(':id/members')
  members(@Param('id', { schema: clubId }) id: string, @Query({ schema: membersQuery }) q: z.infer<typeof membersQuery>) {
    return { members: this.clubs.members(id, q.sort, q.q) };
  }

  @Get(':id/stats')
  stats(@Param('id', { schema: clubId }) id: string) {
    return this.clubs.clubStats(id);
  }

  @Get(':id/chat')
  chatHistory(@CurrentUser() user: User, @Param('id', { schema: clubId }) id: string, @Query({ schema: chatQuery }) q: z.infer<typeof chatQuery>) {
    return this.chat.history(user, id, q.before, q.limit);
  }

  @Post(':id/chat')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  chatPost(@CurrentUser() user: User, @Param('id', { schema: clubId }) id: string, @Body({ schema: chatSchema }) body: z.infer<typeof chatSchema>) {
    return this.chat.post(user, id, body.clientMessageId, body.text);
  }

  @Put(':id/chat/pinned')
  pin(@CurrentUser() user: User, @Param('id', { schema: clubId }) id: string, @Body({ schema: pinSchema }) body: z.infer<typeof pinSchema>) {
    return { pinned: this.chat.pin(user, id, body.messageId) };
  }

  @Delete(':id/chat/:messageId')
  @HttpCode(204)
  chatDelete(@CurrentUser() user: User, @Param('id', { schema: clubId }) id: string, @Param('messageId', { schema: z.uuid() }) messageId: string) {
    this.chat.deleteMessage(user, id, messageId);
  }

  @Post(':id/members/:userId/mute')
  @HttpCode(200)
  mute(
    @CurrentUser() user: User,
    @Param('id', { schema: clubId }) id: string,
    @Param('userId', { schema: member }) target: string,
    @Body({ schema: muteSchema }) body: z.infer<typeof muteSchema>,
  ) {
    return this.chat.mute(user, id, target, body.minutes);
  }

  @Delete(':id/members/:userId/mute')
  @HttpCode(204)
  unmute(@CurrentUser() user: User, @Param('id', { schema: clubId }) id: string, @Param('userId', { schema: member }) target: string) {
    this.chat.unmute(user, id, target);
  }

  @Get(':id/leaderboard')
  leaderboard(@Param('id', { schema: clubId }) id: string) {
    return this.clubs.leaderboard(id);
  }

  @Post(':id/join')
  @HttpCode(200)
  join(@CurrentUser() user: User, @Param('id', { schema: clubId }) id: string) {
    return this.clubs.join(user, id);
  }

  @Delete(':id/join')
  @HttpCode(204)
  cancelJoin(@CurrentUser() user: User, @Param('id', { schema: clubId }) id: string) {
    this.clubs.cancelJoinRequest(user, id);
  }

  @Post(':id/leave')
  @HttpCode(204)
  leave(@CurrentUser() user: User, @Param('id', { schema: clubId }) id: string) {
    this.clubs.leave(user, id);
  }

  @Get(':id/requests')
  requests(@CurrentUser() user: User, @Param('id', { schema: clubId }) id: string) {
    return { requests: this.clubs.requests(user, id) };
  }

  @Post(':id/requests/:userId/approve')
  @HttpCode(200)
  approve(@CurrentUser() user: User, @Param('id', { schema: clubId }) id: string, @Param('userId', { schema: member }) target: string) {
    return this.clubs.approve(user, id, target);
  }

  @Post(':id/requests/:userId/reject')
  @HttpCode(204)
  reject(@CurrentUser() user: User, @Param('id', { schema: clubId }) id: string, @Param('userId', { schema: member }) target: string) {
    this.clubs.reject(user, id, target);
  }

  @Delete(':id/members/:userId')
  @HttpCode(204)
  kick(@CurrentUser() user: User, @Param('id', { schema: clubId }) id: string, @Param('userId', { schema: member }) target: string) {
    this.clubs.kick(user, id, target);
  }

  @Patch(':id/members/:userId')
  setRole(
    @CurrentUser() user: User,
    @Param('id', { schema: clubId }) id: string,
    @Param('userId', { schema: member }) target: string,
    @Body({ schema: roleSchema }) body: z.infer<typeof roleSchema>,
  ) {
    return this.clubs.setRole(user, id, target, body.role);
  }
}
