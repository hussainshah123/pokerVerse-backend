import { Module } from '@nestjs/common';
import { AppConfigModule } from '../app-config/app-config.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { ClubsModule } from '../clubs/clubs.module.js';
import { LiveOpsModule } from '../liveops/liveops.module.js';
import { LobbyModule } from '../lobby/lobby.module.js';
import { ProgressionModule } from '../progression/progression.module.js';
import { PurchasesModule } from '../purchases/purchases.module.js';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { RewardsModule } from '../rewards/rewards.module.js';
import { SocialModule } from '../social/social.module.js';
import { SupportModule } from '../support/support.module.js';
import { TablesModule } from '../tables/tables.module.js';
import { TournamentsModule } from '../tournaments/tournaments.module.js';
import { UsersModule } from '../users/users.module.js';
import { WalletModule } from '../wallet/wallet.module.js';
import { AdminCommunityService } from './admin-community.service.js';
import { AdminEconomyService } from './admin-economy.service.js';
import { AdminGamesService } from './admin-games.service.js';
import { AdminMetricsService } from './admin-metrics.service.js';
import { AdminPlayersService } from './admin-players.service.js';
import { AdminSettingsService } from './admin-settings.service.js';
import {
  AdminAnalyticsController,
  AdminBillingController,
  AdminClubsController,
  AdminContentController,
  AdminDashboardController,
  AdminEventsController,
  AdminPlayersController,
  AdminRewardsController,
  AdminSettingsController,
  AdminSupportController,
  AdminTablesController,
  AdminTableTemplatesController,
  AdminTournamentsController,
  AdminWalletController,
} from './admin.controllers.js';
import { AdminCoreModule } from './core/admin-core.module.js';

/**
 * Admin console API (spec §16): /v1/admin/*, admin accounts + RBAC
 * (AdminCoreModule) and one audit log. Reads the other modules' in-memory
 * services; nothing imports this module.
 */
@Module({
  imports: [
    AdminCoreModule,
    UsersModule,
    AuthModule,
    WalletModule,
    PurchasesModule,
    TablesModule,
    TournamentsModule,
    ClubsModule,
    RewardsModule,
    LiveOpsModule,
    LobbyModule,
    SupportModule,
    SocialModule,
    ProgressionModule,
    AppConfigModule,
    RealtimeModule,
  ],
  controllers: [
    AdminDashboardController,
    AdminPlayersController,
    AdminTablesController,
    AdminTableTemplatesController,
    AdminWalletController,
    AdminBillingController,
    AdminTournamentsController,
    AdminClubsController,
    AdminRewardsController,
    AdminEventsController,
    AdminContentController,
    AdminSupportController,
    AdminAnalyticsController,
    AdminSettingsController,
  ],
  providers: [AdminMetricsService, AdminPlayersService, AdminEconomyService, AdminGamesService, AdminCommunityService, AdminSettingsService],
})
export class AdminModule {}
