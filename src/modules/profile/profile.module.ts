import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { ClubsModule } from '../clubs/clubs.module.js';
import { MessagesModule } from '../messages/messages.module.js';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { SocialModule } from '../social/social.module.js';
import { SupportModule } from '../support/support.module.js';
import { UsersModule } from '../users/users.module.js';
import { WalletModule } from '../wallet/wallet.module.js';
import { AccountLinkController, EmailVerificationController, PlayersController, ProfileController } from './profile.controller.js';
import { ProfileService } from './profile.service.js';
import { SettingsService } from './settings.service.js';

@Module({
  imports: [UsersModule, WalletModule, AuthModule, SocialModule, ClubsModule, SupportModule, RealtimeModule, MessagesModule],
  controllers: [ProfileController, PlayersController, EmailVerificationController, AccountLinkController],
  providers: [ProfileService, SettingsService],
  exports: [ProfileService, SettingsService],
})
export class ProfileModule {}
