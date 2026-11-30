import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { NOTIFICATION_CATEGORIES } from '../../contracts/accounts.contracts.js';
import { UserThrottlerGuard } from '../../common/user-throttler.guard.js';
import type { User } from '../users/users.repository.js';
import { NotificationsService } from './notifications.service.js';

const listQuery = z.object({ cursor: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(100).default(30) });
const readSchema = z
  .strictObject({ ids: z.array(z.uuid()).max(200).optional(), all: z.boolean().optional() })
  .refine((o) => o.all === true || (o.ids?.length ?? 0) > 0, 'Pass ids or all: true');
// FCM registration tokens are ~150-200 chars; allow headroom.
const token = z.string().trim().min(20).max(4096);
const deviceSchema = z.strictObject({ token, platform: z.enum(['android', 'ios']), appVersion: z.string().trim().min(1).max(32) });
const minute = z.number().int().min(0).max(1439);
const prefsSchema = z
  .strictObject({
    categories: z.partialRecord(z.enum(NOTIFICATION_CATEGORIES), z.boolean()).optional(),
    quietHours: z
      .strictObject({ enabled: z.boolean(), startMinute: minute, endMinute: minute, tzOffsetMinutes: z.number().int().min(-720).max(840) })
      .partial()
      .optional(),
  })
  .refine((o) => o.categories !== undefined || o.quietHours !== undefined, 'Nothing to update');

@UseGuards(UserThrottlerGuard)
@Throttle({ default: { limit: 60, ttl: 60_000 } })
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  list(@CurrentUser() user: User, @Query({ schema: listQuery }) q: z.infer<typeof listQuery>) {
    return this.notifications.list(user.id, q.cursor, q.limit);
  }

  @Post('read')
  @HttpCode(200)
  read(@CurrentUser() user: User, @Body({ schema: readSchema }) body: z.infer<typeof readSchema>) {
    return this.notifications.markRead(user.id, body.ids, body.all);
  }

  @Post('devices')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  register(@CurrentUser() user: User, @Body({ schema: deviceSchema }) body: z.infer<typeof deviceSchema>) {
    return this.notifications.registerDevice(user.id, body);
  }

  @Delete('devices/:token')
  @HttpCode(204)
  unregister(@CurrentUser() user: User, @Param('token', { schema: token }) t: string) {
    this.notifications.removeDevice(user.id, t);
  }

  @Get('preferences')
  preferences(@CurrentUser() user: User) {
    return this.notifications.preferences(user.id);
  }

  @Patch('preferences')
  updatePreferences(@CurrentUser() user: User, @Body({ schema: prefsSchema }) body: z.infer<typeof prefsSchema>) {
    return this.notifications.updatePreferences(user.id, body);
  }
}
