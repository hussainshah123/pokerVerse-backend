import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthenticationModule } from '@nestjs/authentication';
import { ThrottlerModule } from '@nestjs/throttler';
import { createObserveModule } from '@nestjs/observe';
import { AdminModule } from './modules/admin/admin.module.js';
import { AppConfigModule } from './modules/app-config/app-config.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { ClubsModule } from './modules/clubs/clubs.module.js';
import { MessagesModule } from './modules/messages/messages.module.js';
import { ModerationModule } from './modules/moderation/moderation.module.js';
import { NotificationsModule } from './modules/notifications/notifications.module.js';
import { ProfileModule } from './modules/profile/profile.module.js';
import { SocialModule } from './modules/social/social.module.js';
import { SupportModule } from './modules/support/support.module.js';
import { HealthController } from './modules/health/health.controller.js';
import { PurchasesModule } from './modules/purchases/purchases.module.js';
import { RewardsModule } from './modules/rewards/rewards.module.js';
import { TablesModule } from './modules/tables/tables.module.js';
import { UsersModule } from './modules/users/users.module.js';
import { WalletModule } from './modules/wallet/wallet.module.js';
// Progression, economy, tournaments and ops (game-systems agent).
import { AdsModule } from './modules/ads/ads.module.js';
import { AnalyticsModule } from './modules/analytics/analytics.module.js';
import { CosmeticsModule } from './modules/cosmetics/cosmetics.module.js';
import { FraudModule } from './modules/fraud/fraud.module.js';
import { LeaderboardsModule } from './modules/leaderboards/leaderboards.module.js';
import { LiveOpsModule } from './modules/liveops/liveops.module.js';
import { LobbyModule } from './modules/lobby/lobby.module.js';
import { MissionsModule } from './modules/missions/missions.module.js';
import { OpsModule } from './modules/ops/ops.module.js';
import { ProgressionModule } from './modules/progression/progression.module.js';
import { TournamentsModule } from './modules/tournaments/tournaments.module.js';

export const { ObserveModule, ObserveInstrument } = createObserveModule();

// ConfigModule.forRoot() loads .env synchronously, before the options below read process.env.
const config = ConfigModule.forRoot({ isGlobal: true });

@Module({
  imports: [
    config,
    // Distributed tracing, auto-correlated logs, request/job metrics, error
    // telemetry, alarms, and more — out of the box. Sign up at https://observe.nestjs.com,
    // then run `npx @nestjs/observe link` to write your key pair into .env.
    ObserveModule.forRoot({
      enabled: process.env.NODE_ENV !== 'test',
      appKey: process.env.OBSERVE_APP_KEY ?? 'YOUR_APP_KEY',
      appSecret: process.env.OBSERVE_APP_SECRET ?? 'YOUR_APP_SECRET',
      serviceId: 'zynga-backend',
    }),
    // Global guard: every route and socket message needs a valid access token unless @Public().
    AuthenticationModule.forRoot({
      accessToken: { key: requireSecret(), ttl: '30m' },
      refreshToken: { ttl: '30d' },
    }),
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 30 }]),
    UsersModule,
    WalletModule,
    AuthModule,
    RewardsModule,
    TablesModule,
    PurchasesModule,
    LiveOpsModule,
    CosmeticsModule,
    ProgressionModule,
    AnalyticsModule,
    MissionsModule,
    LeaderboardsModule,
    TournamentsModule,
    FraudModule,
    LobbyModule,
    AdsModule,
    OpsModule,
    SocialModule,
    ClubsModule,
    SupportModule,
    MessagesModule,
    NotificationsModule,
    ProfileModule,
    AppConfigModule,
    ModerationModule,
    AdminModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}

function requireSecret(): string {
  const key = process.env.JWT_SECRET;
  if (!key) throw new Error('JWT_SECRET is not set. Copy .env.example to .env and set a 32+ byte secret.');
  return key;
}
