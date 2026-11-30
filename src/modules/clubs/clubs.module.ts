import { Module } from '@nestjs/common';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { SocialModule } from '../social/social.module.js';
import { TablesModule } from '../tables/tables.module.js';
import { UsersModule } from '../users/users.module.js';
import { ClubChatService } from './club-chat.service.js';
import { ClubsController } from './clubs.controller.js';
import { ClubsService } from './clubs.service.js';
import { HandStatsService } from './hand-stats.service.js';

@Module({
  imports: [UsersModule, SocialModule, TablesModule, RealtimeModule],
  controllers: [ClubsController],
  providers: [ClubsService, ClubChatService, HandStatsService],
  exports: [ClubsService, ClubChatService, HandStatsService],
})
export class ClubsModule {}
