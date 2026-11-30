import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { CurrentUser, Public } from '@nestjs/authentication';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { TICKET_CATEGORIES, type FaqResponse } from '../../contracts/accounts.contracts.js';
import { UserThrottlerGuard } from '../../common/user-throttler.guard.js';
import { AllowDuringMaintenance } from '../app-config/maintenance.guard.js';
import type { User } from '../users/users.repository.js';
import { FAQ } from './faq.js';
import { SupportService } from './support.service.js';

export const MAX_LOG_BYTES = 10 * 1024;

const ticketSchema = z.strictObject({
  category: z.enum(TICKET_CATEGORIES),
  subject: z.string().trim().min(3).max(120),
  message: z.string().trim().min(10).max(4_000),
  requestId: z.string().min(1).max(64).optional(),
});
const bugSchema = z.strictObject({
  appVersion: z.string().trim().min(1).max(32),
  device: z.string().trim().min(1).max(120),
  description: z.string().trim().min(10).max(4_000),
  logs: z
    .string()
    .max(MAX_LOG_BYTES)
    .refine((s) => Buffer.byteLength(s, 'utf8') <= MAX_LOG_BYTES, 'Logs must be at most 10 KB')
    .optional(),
});

/** Help stays reachable during maintenance. */
@AllowDuringMaintenance()
@UseGuards(UserThrottlerGuard)
@Throttle({ default: { limit: 30, ttl: 60_000 } })
@Controller('support')
export class SupportController {
  constructor(private readonly support: SupportService) {}

  @Public()
  @Get('faq')
  faq(): FaqResponse {
    return { entries: FAQ.map((e) => ({ ...e })) };
  }

  @Post('tickets')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  createTicket(@CurrentUser() user: User, @Body({ schema: ticketSchema }) body: z.infer<typeof ticketSchema>) {
    return this.support.createTicket(user, body);
  }

  @Get('tickets')
  tickets(@CurrentUser() user: User) {
    return { tickets: this.support.ticketsOf(user.id) };
  }

  @Get('tickets/:id')
  ticket(@CurrentUser() user: User, @Param('id', { schema: z.uuid() }) id: string) {
    return this.support.ticket(user, id);
  }

  @Post('bugs')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  createBug(@CurrentUser() user: User, @Body({ schema: bugSchema }) body: z.infer<typeof bugSchema>) {
    return this.support.createBug(user, body);
  }
}
