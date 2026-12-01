import { Body, Controller, Delete, Get, Header, HttpCode, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { CurrentUser, Public } from '@nestjs/authentication';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { DELETE_ACCOUNT_PHRASE, SUPPORTED_LANGUAGES, type CountriesResponse } from '../../contracts/accounts.contracts.js';
import { sessionIdFromRequest, UserThrottlerGuard } from '../../common/user-throttler.guard.js';
import { AuthService } from '../auth/auth.service.js';
import { EmailVerificationService } from '../auth/email-verification.service.js';
import { COUNTRIES } from '../users/countries.js';
import type { User } from '../users/users.repository.js';
import { ProfileService } from './profile.service.js';
import { SettingsService } from './settings.service.js';

// Format only; the policy (reserved words, profanity, cooldown) answers with a `code`.
const username = z.string().trim().min(1).max(64);
const avatar = z.string().trim().min(1).max(64);
const country = z
  .string()
  .trim()
  .length(2)
  .transform((s) => s.toUpperCase());
const updateSchema = z
  .strictObject({ avatar: avatar.optional(), username: username.optional(), country: country.nullable().optional() })
  .refine((o) => o.avatar !== undefined || o.username !== undefined || o.country !== undefined, 'Nothing to update');
const setupSchema = z.strictObject({
  username: username.optional(),
  avatar,
  country: country.optional(),
  birthYear: z.number().int().min(1900).max(9999).optional(),
});
const availabilityQuery = z.object({ u: z.string().max(64) });
const privacySchema = z
  .strictObject({
    showOnlineStatus: z.boolean().optional(),
    allowFriendRequests: z.enum(['EVERYONE', 'NOBODY']).optional(),
    allowInvites: z.enum(['EVERYONE', 'FRIENDS', 'NOBODY']).optional(),
    allowMessages: z.enum(['EVERYONE', 'FRIENDS', 'NOBODY']).optional(),
    showInLeaderboards: z.boolean().optional(),
  })
  .refine((o) => Object.values(o).some((v) => v !== undefined), 'Nothing to update');
const deleteSchema = z.strictObject({ password: z.string().max(128).optional(), confirm: z.literal(DELETE_ACCOUNT_PHRASE).optional() });
const searchQuery = z.object({ q: z.string().trim().min(2).max(24) });
const playerParam = z.string().trim().min(1).max(64);
const verifySchema = z.strictObject({ code: z.string().regex(/^\d{6}$/, '6 digits') });
const volume = z.number().min(0).max(1);
const preferencesSchema = z
  .strictObject({
    audio: z.strictObject({ sfx: z.boolean(), sfxVolume: volume, music: z.boolean(), musicVolume: volume }).partial().optional(),
    gameplay: z
      .strictObject({
        haptics: z.boolean(),
        animationQuality: z.enum(['HIGH', 'BALANCED', 'LOW']),
        fourColorDeck: z.boolean(),
        confirmAllIn: z.boolean(),
        autoMuck: z.boolean(),
        showBigBlinds: z.boolean(),
        autoRebuyDefault: z.boolean(),
        autoTopUpDefault: z.boolean(),
        tableTheme: z.string().trim().min(1).max(64).nullable(),
      })
      .partial()
      .optional(),
    language: z.enum(SUPPORTED_LANGUAGES).optional(),
    updatedAt: z.number().int().nonnegative().optional(),
  })
  .refine((o) => o.audio !== undefined || o.gameplay !== undefined || o.language !== undefined, 'Nothing to update');
const nonce = z.string().min(1).max(256).optional();
const linkGoogleSchema = z.strictObject({ idToken: z.string().min(1).max(8192), nonce });
const linkAppleSchema = z.strictObject({ identityToken: z.string().min(1).max(8192), nonce });

@UseGuards(UserThrottlerGuard)
@Throttle({ default: { limit: 60, ttl: 60_000 } })
@Controller('profile')
export class ProfileController {
  constructor(
    private readonly profile: ProfileService,
    private readonly settings: SettingsService,
  ) {}

  @Get('me')
  me(@CurrentUser() user: User) {
    return this.profile.me(user);
  }

  @Patch()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  update(@CurrentUser() user: User, @Body({ schema: updateSchema }) body: z.infer<typeof updateSchema>) {
    return this.profile.update(user, body);
  }

  @Post('setup')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  setup(@CurrentUser() user: User, @Body({ schema: setupSchema }) body: z.infer<typeof setupSchema>) {
    return this.profile.setup(user, body);
  }

  @Public()
  @Get('countries')
  countries(): CountriesResponse {
    return { countries: COUNTRIES.map((c) => ({ ...c })) };
  }

  @Get('avatars')
  avatars(@CurrentUser() user: User) {
    return this.profile.avatarsFor(user);
  }

  @Get('username-available')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  usernameAvailable(@CurrentUser() user: User, @Query({ schema: availabilityQuery }) q: z.infer<typeof availabilityQuery>) {
    return this.profile.usernameAvailability(q.u, user);
  }

  @Get('privacy')
  privacy(@CurrentUser() user: User) {
    return this.profile.privacySettings(user);
  }

  @Patch('privacy')
  updatePrivacy(@CurrentUser() user: User, @Body({ schema: privacySchema }) body: z.infer<typeof privacySchema>) {
    return this.profile.updatePrivacy(user, body);
  }

  @Get('account')
  account(@CurrentUser() user: User) {
    return this.profile.accountSummary(user);
  }

  @Get('preferences')
  preferences(@CurrentUser() user: User) {
    return this.settings.preferences(user.id);
  }

  @Patch('preferences')
  updatePreferences(@CurrentUser() user: User, @Body({ schema: preferencesSchema }) body: z.infer<typeof preferencesSchema>) {
    return this.settings.updatePreferences(user.id, body);
  }

  @Post('export-requests')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  createExport(@CurrentUser() user: User) {
    return this.settings.createExport(user.id, () => this.profile.exportData(user));
  }

  @Get('export-requests/:id')
  @Header('Content-Disposition', 'attachment; filename="pokerverse-data-export.json"')
  downloadExport(@CurrentUser() user: User, @Param('id', { schema: z.uuid() }) id: string) {
    return this.settings.exportFile(user.id, id);
  }

  @Get('export')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  export(@CurrentUser() user: User) {
    return this.profile.exportData(user);
  }

  @Delete()
  @HttpCode(204)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async delete(@CurrentUser() user: User, @Body({ schema: deleteSchema }) body: z.infer<typeof deleteSchema>) {
    await this.profile.deleteAccount(user, body);
  }

  /** Deletion with a grace period (the app's flow): schedule, check, cancel. */
  @Post('deletion')
  @HttpCode(201)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  scheduleDeletion(@CurrentUser() user: User, @Body({ schema: deleteSchema }) body: z.infer<typeof deleteSchema>, @Req() req: { headers: Record<string, unknown> }) {
    return this.profile.scheduleDeletion(user, body, sessionIdFromRequest(req) ?? undefined);
  }

  @Get('deletion')
  deletionStatus(@CurrentUser() user: User) {
    return { pendingDeletion: this.profile.deletionStatus(user) };
  }

  @Delete('deletion')
  @HttpCode(204)
  cancelDeletion(@CurrentUser() user: User) {
    this.profile.cancelDeletion(user);
  }
}

@UseGuards(UserThrottlerGuard)
@Throttle({ default: { limit: 60, ttl: 60_000 } })
@Controller('players')
export class PlayersController {
  constructor(private readonly profile: ProfileService) {}

  // Static paths before ':id'. (`players/online` belongs to the lobby controller.)
  @Get('recent')
  recent(@CurrentUser() user: User) {
    return this.profile.recentPlayers(user);
  }

  @Get('search')
  search(@CurrentUser() user: User, @Query({ schema: searchQuery }) q: z.infer<typeof searchQuery>) {
    return this.profile.search(user, q.q);
  }

  @Get(':id')
  player(@CurrentUser() user: User, @Param('id', { schema: playerParam }) id: string) {
    return this.profile.publicProfile(user, id);
  }
}

/** Email verification (lives here because it answers with the profile). */
@UseGuards(UserThrottlerGuard)
@Controller('auth/email')
export class EmailVerificationController {
  constructor(
    private readonly verification: EmailVerificationService,
    private readonly profile: ProfileService,
  ) {}

  @Post('send-code')
  @HttpCode(202)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  send(@CurrentUser() user: User) {
    return this.verification.sendCode(user);
  }

  @Post('verify')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  verify(@CurrentUser() user: User, @Body({ schema: verifySchema }) body: z.infer<typeof verifySchema>) {
    return this.profile.me(this.verification.verify(user, body.code));
  }
}

/** Google / Apple linking for a signed-in account (answers with the account summary). */
@UseGuards(UserThrottlerGuard)
@Throttle({ default: { limit: 10, ttl: 60_000 } })
@Controller('auth/link')
export class AccountLinkController {
  constructor(
    private readonly auth: AuthService,
    private readonly profile: ProfileService,
  ) {}

  @Post('google')
  @HttpCode(200)
  async google(@CurrentUser() user: User, @Body({ schema: linkGoogleSchema }) body: z.infer<typeof linkGoogleSchema>) {
    return this.profile.accountSummary(await this.auth.linkOAuth(user, 'google', body.idToken, body.nonce));
  }

  @Post('apple')
  @HttpCode(200)
  async apple(@CurrentUser() user: User, @Body({ schema: linkAppleSchema }) body: z.infer<typeof linkAppleSchema>) {
    return this.profile.accountSummary(await this.auth.linkOAuth(user, 'apple', body.identityToken, body.nonce));
  }

  @Delete(':provider')
  unlink(@CurrentUser() user: User, @Param('provider', { schema: z.enum(['google', 'apple']) }) provider: 'google' | 'apple') {
    return this.profile.accountSummary(this.auth.unlinkOAuth(user, provider));
  }
}
