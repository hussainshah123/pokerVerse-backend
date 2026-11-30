import { Controller, Get, Module, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { z } from 'zod';
import { ProgressionModule } from '../progression/progression.module.js';
import { TablesModule } from '../tables/tables.module.js';
import { UsersModule } from '../users/users.module.js';
import type { User } from '../users/users.repository.js';
import { LeaderboardsService } from './leaderboards.service.js';

const query = z.strictObject({
  board: z.enum(['CHIPS_WON', 'HANDS_WON', 'LEVEL']).default('CHIPS_WON'),
  period: z.enum(['DAILY', 'WEEKLY', 'ALL_TIME']).default('WEEKLY'),
});

@Controller('leaderboards')
export class LeaderboardsController {
  constructor(private readonly boards: LeaderboardsService) {}

  @Get()
  get(@CurrentUser() user: User, @Query({ schema: query }) q: z.infer<typeof query>) {
    return this.boards.get(q.board, q.period, user.id);
  }
}

@Module({
  imports: [TablesModule, UsersModule, ProgressionModule],
  controllers: [LeaderboardsController],
  providers: [LeaderboardsService],
  exports: [LeaderboardsService],
})
export class LeaderboardsModule {}
