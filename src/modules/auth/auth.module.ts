import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { UsersModule } from '../users/users.module.js';
import { WalletModule } from '../wallet/wallet.module.js';
import { AccountAuthController, AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { JwtAuth } from './jwt-auth.provider.js';
import { DevLogMailService, MailService } from './mail.service.js';
import { EmailVerificationService } from './email-verification.service.js';
import { MeController } from './me.controller.js';
import { OAUTH_VERIFIERS, OAuthService, oauthVerifiersFromConfig } from './oauth.service.js';
import { PasswordResetCodesService } from './password-reset.service.js';
import { SessionsService } from './sessions.service.js';

@Module({
  imports: [UsersModule, WalletModule, RealtimeModule],
  controllers: [AuthController, AccountAuthController, MeController],
  providers: [
    AuthService,
    JwtAuth,
    SessionsService,
    PasswordResetCodesService,
    EmailVerificationService,
    OAuthService,
    DevLogMailService,
    { provide: MailService, useExisting: DevLogMailService },
    { provide: OAUTH_VERIFIERS, inject: [ConfigService], useFactory: oauthVerifiersFromConfig },
  ],
  exports: [AuthService, SessionsService, EmailVerificationService, MailService, DevLogMailService],
})
export class AuthModule {}
