import { Controller, Get, HttpCode, Module, Param, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { z } from 'zod';
import { UserThrottlerGuard } from '../ops/user-throttler.guard.js';
import { ProgressionModule } from '../progression/progression.module.js';
import { TablesModule } from '../tables/tables.module.js';
import { UsersModule } from '../users/users.module.js';
import type { User } from '../users/users.repository.js';
import { WalletModule } from '../wallet/wallet.module.js';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { TournamentsService } from './tournaments.service.js';

const id = z.string().uuid();
const listQuery = z.strictObject({
  status: z.enum(['UPCOMING', 'REGISTRATION', 'LATE_REGISTRATION', 'RUNNING', 'FINAL_TABLE', 'COMPLETED', 'CANCELLED']).optional(),
  type: z.enum(['SIT_AND_GO', 'SCHEDULED']).optional(),
});

@Controller('tournaments')
export class TournamentsController {
  constructor(private readonly tournaments: TournamentsService) {}

  @Get()
  list(@CurrentUser() user: User, @Query({ schema: listQuery }) q: z.infer<typeof listQuery>) {
    return { items: this.tournaments.list(user.id, q) };
  }

  @Get('me')
  mine(@CurrentUser() user: User) {
    return { items: this.tournaments.mine(user.id) };
  }

  @Get(':id')
  get(@CurrentUser() user: User, @Param('id', { schema: id }) tid: string) {
    return this.tournaments.view(this.tournaments.get(tid), user.id);
  }

  @Get(':id/players')
  players(@Param('id', { schema: id }) tid: string) {
    return this.tournaments.players(tid);
  }

  @Get(':id/standings')
  standings(@Param('id', { schema: id }) tid: string) {
    return this.tournaments.standings(tid);
  }

  @Get(':id/results')
  results(@Param('id', { schema: id }) tid: string) {
    return this.tournaments.results(tid);
  }

  @Post(':id/register')
  @HttpCode(200)
  @UseGuards(UserThrottlerGuard)
  register(@CurrentUser() user: User, @Param('id', { schema: id }) tid: string) {
    return this.tournaments.register(user, tid);
  }

  @Post(':id/unregister')
  @HttpCode(200)
  @UseGuards(UserThrottlerGuard)
  unregister(@CurrentUser() user: User, @Param('id', { schema: id }) tid: string) {
    return this.tournaments.unregister(user, tid);
  }
}

@Module({
  imports: [TablesModule, WalletModule, UsersModule, ProgressionModule, RealtimeModule],
  controllers: [TournamentsController],
  providers: [TournamentsService],
  exports: [TournamentsService],
})
export class TournamentsModule {}
