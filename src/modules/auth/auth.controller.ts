import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { CurrentUser, Public } from '@nestjs/authentication';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { z } from 'zod';
import type { SessionsResponse } from '../../contracts/accounts.contracts.js';
import { sessionIdFromRequest, UserThrottlerGuard } from '../../common/user-throttler.guard.js';
import { AllowDuringMaintenance } from '../app-config/maintenance.guard.js';
import type { User } from '../users/users.repository.js';
import { AuthService } from './auth.service.js';
import { PasswordResetCodesService } from './password-reset.service.js';
import { clientSource } from '../users/user-activity.service.js';
import { deviceLabel, SessionsService } from './sessions.service.js';

const username = z
  .string()
  .trim()
  .min(3)
  .max(24)
  .regex(/^[A-Za-z0-9_]+$/, 'Letters, digits and underscores only');
const email = z.email().max(254);
const newPassword = z.string().min(8).max(128);

const registerSchema = z.strictObject({ email, username, password: newPassword });
const loginSchema = z.strictObject({ email: z.string().max(254), password: z.string().min(1).max(128) });
const guestSchema = z.strictObject({ username: username.optional() });
const refreshSchema = z.strictObject({ refreshToken: z.string().min(1).max(512) });
const forgotSchema = z.strictObject({ email: z.string().trim().max(254) });
const resetSchema = z.strictObject({ email: z.string().trim().max(254), code: z.string().regex(/^\d{6}$/, '6 digits'), newPassword });
const nonce = z.string().min(1).max(256).optional();
const googleSchema = z.strictObject({ idToken: z.string().min(1).max(8192), nonce });
const appleSchema = z.strictObject({
  identityToken: z.string().min(1).max(8192),
  fullName: z.strictObject({ givenName: z.string().max(64).optional(), familyName: z.string().max(64).optional() }).optional(),
  nonce,
});
const linkEmailSchema = z.strictObject({ email, password: newPassword });
const sessionIdSchema = z.uuid();

type Req = { headers: Record<string, unknown> };

@Public()
@UseGuards(ThrottlerGuard)
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly resets: PasswordResetCodesService,
  ) {}

  @Post('register')
  register(@Body({ schema: registerSchema }) body: z.infer<typeof registerSchema>, @Req() req: Req, @Headers('x-device-name') device?: string) {
    return this.auth.register(body.email, body.username, body.password, deviceLabel(device), clientSource(req.headers));
  }

  @Post('guest')
  guest(@Body({ schema: guestSchema }) body: z.infer<typeof guestSchema>, @Req() req: Req, @Headers('x-device-name') device?: string) {
    return this.auth.guest(body.username, deviceLabel(device), clientSource(req.headers));
  }

  @Post('login')
  @HttpCode(200)
  login(@Body({ schema: loginSchema }) body: z.infer<typeof loginSchema>, @Req() req: Req, @Headers('x-device-name') device?: string) {
    return this.auth.login(body.email, body.password, deviceLabel(device), clientSource(req.headers));
  }

  @Post('refresh')
  @HttpCode(200)
  @AllowDuringMaintenance()
  refresh(@Body({ schema: refreshSchema }) body: z.infer<typeof refreshSchema>, @Req() req: Req) {
    return this.auth.refresh(body.refreshToken, clientSource(req.headers));
  }

  @Post('logout')
  @HttpCode(204)
  @AllowDuringMaintenance()
  async logout(@Body({ schema: refreshSchema }) body: z.infer<typeof refreshSchema>) {
    await this.auth.logout(body.refreshToken);
  }

  /** Always 202, whether or not the address has an account. */
  @Post('password/forgot')
  @HttpCode(202)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  forgot(@Body({ schema: forgotSchema }) body: z.infer<typeof forgotSchema>) {
    this.resets.request(body.email);
    return { accepted: true };
  }

  @Post('password/reset')
  @HttpCode(204)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async reset(@Body({ schema: resetSchema }) body: z.infer<typeof resetSchema>) {
    await this.resets.reset(body.email, body.code, body.newPassword);
  }

  @Post('oauth/google')
  @HttpCode(200)
  google(@Body({ schema: googleSchema }) body: z.infer<typeof googleSchema>, @Req() req: Req, @Headers('x-device-name') device?: string) {
    return this.auth.oauthSignIn('google', body.idToken, { nonce: body.nonce }, deviceLabel(device), clientSource(req.headers));
  }

  @Post('oauth/apple')
  @HttpCode(200)
  apple(@Body({ schema: appleSchema }) body: z.infer<typeof appleSchema>, @Req() req: Req, @Headers('x-device-name') device?: string) {
    return this.auth.oauthSignIn('apple', body.identityToken, { nonce: body.nonce, givenName: body.fullName?.givenName }, deviceLabel(device), clientSource(req.headers));
  }
}

/** Signed-in account routes under /auth. */
@UseGuards(UserThrottlerGuard)
@Controller('auth')
export class AccountAuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly sessions: SessionsService,
  ) {}

  @Post('link-email')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async linkEmail(@CurrentUser() user: User, @Body({ schema: linkEmailSchema }) body: z.infer<typeof linkEmailSchema>) {
    return this.auth.me(await this.auth.linkEmail(user, body.email, body.password));
  }

  @Get('sessions')
  list(@CurrentUser() user: User, @Req() req: Req): SessionsResponse {
    return { sessions: this.sessions.list(user.id, sessionIdFromRequest(req)) };
  }

  @Delete('sessions/:id')
  @HttpCode(204)
  async revoke(@CurrentUser() user: User, @Param('id', { schema: sessionIdSchema }) id: string) {
    await this.sessions.revokeSession(user.id, id);
  }

  @Post('logout-all')
  @HttpCode(204)
  @AllowDuringMaintenance()
  async logoutAll(@CurrentUser() user: User) {
    await this.auth.logoutAll(user.id);
  }
}
