import { Module } from '@nestjs/common';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { UsersModule } from '../users/users.module.js';
import { PlayerDirectory } from './player-directory.service.js';
import { PrivacyService } from './privacy.service.js';
import { ReportsService } from './reports.service.js';
import { SocialGraph } from './social-graph.js';
import { ReportsController, SocialController } from './social.controller.js';
import { SocialService } from './social.service.js';

/**
 * Friends, blocks, follows, privacy and reports. Depends only on users and
 * the realtime notifier (not on tables), so TablesModule can import it for
 * `PrivacyService.canInvite()` / `showsOnline()` and `SocialService.isBlocked()`.
 */
@Module({
  imports: [UsersModule, RealtimeModule],
  controllers: [SocialController, ReportsController],
  providers: [SocialGraph, PrivacyService, PlayerDirectory, SocialService, ReportsService],
  exports: [PrivacyService, PlayerDirectory, SocialService, ReportsService, SocialGraph],
})
export class SocialModule {}
