import { BadRequestException, HttpStatus, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { DELETION_GRACE_DAYS, type DeletionScheduleView } from '../../contracts/moderation.contracts.js';
import { PasswordHasher } from '@nestjs/authentication';
import {
  DELETE_ACCOUNT_PHRASE,
  MIN_PLAYER_AGE,
  USERNAME_RULES,
  type AccountExport,
  type AccountSummaryResponse,
  type SignInMethod,
  type AvatarsResponse,
  type DeleteAccountRequest,
  type PlayerSearchResponse,
  type PrivacySettings,
  type ProfileMeResponse,
  type ProfileSetupRequest,
  type PublicCard,
  type PublicPlayerProfile,
  type RecentPlayersResponse,
  type UpdatePrivacyRequest,
  type UpdateProfileRequest,
  type UsernameAvailabilityResponse,
} from '../../contracts/accounts.contracts.js';
import { accountError } from '../../common/account-errors.js';
import { AuthService } from '../auth/auth.service.js';
import { SessionsService } from '../auth/sessions.service.js';
import { ClubsService } from '../clubs/clubs.service.js';
import { HandStatsService } from '../clubs/hand-stats.service.js';
import { MessagesService } from '../messages/messages.service.js';
import { UserNotifier } from '../realtime/user-notifier.service.js';
import { PlayerDirectory } from '../social/player-directory.service.js';
import { PrivacyService } from '../social/privacy.service.js';
import { ReportsService } from '../social/reports.service.js';
import { SocialService } from '../social/social.service.js';
import { SupportService } from '../support/support.service.js';
import { AvatarsService } from '../users/avatars.service.js';
import { isCountryCode } from '../users/countries.js';
import { looksLikePlayerId, usernameProblem } from '../users/username-policy.js';
import { UsersRepository, type User } from '../users/users.repository.js';
import { WalletService } from '../wallet/wallet.service.js';

const RENAME_COOLDOWN_MS = USERNAME_RULES.renameCooldownDays * 24 * 60 * 60 * 1000;
const SEARCH_LIMIT = 20;

/**
 * The player's own profile (identity, avatar, country, first-run setup,
 * privacy), public profiles and search, account deletion and data export.
 */
@Injectable()
export class ProfileService implements OnModuleInit, OnModuleDestroy {
  now: () => number = Date.now;
  private readonly deletionLog = new Logger('AccountDeletion');
  /** userId → scheduled deletion (grace period; logging in and cancelling keeps the account). */
  private readonly pendingDeletions = new Map<string, DeletionScheduleView>();
  private deletionSweeper: NodeJS.Timeout | null = null;

  constructor(
    private readonly users: UsersRepository,
    private readonly avatars: AvatarsService,
    private readonly wallet: WalletService,
    private readonly auth: AuthService,
    private readonly sessions: SessionsService,
    private readonly hasher: PasswordHasher,
    private readonly privacy: PrivacyService,
    private readonly social: SocialService,
    private readonly directory: PlayerDirectory,
    private readonly reports: ReportsService,
    private readonly clubs: ClubsService,
    private readonly stats: HandStatsService,
    private readonly support: SupportService,
    private readonly notifier: UserNotifier,
    private readonly messages: MessagesService,
  ) {}

  // ---------------------------------------------------------------- own --

  me(user: User): ProfileMeResponse {
    const nextRename = user.usernameChangedAt ? user.usernameChangedAt.getTime() + RENAME_COOLDOWN_MS : null;
    return {
      id: user.id,
      playerId: user.playerId,
      username: user.username,
      email: user.email,
      emailVerified: user.emailVerified,
      avatar: user.avatar,
      country: user.country,
      level: user.level,
      xp: user.xp,
      isGuest: user.isGuest,
      profileCompleted: user.profileCompleted,
      birthYear: user.birthYear,
      hasPassword: this.users.passwordHashOf(user.id) !== null,
      linkedProviders: this.users.linkedProviders(user.id),
      createdAt: user.createdAt.getTime(),
      usernameChangeAvailableAt: nextRename && nextRename > this.now() ? nextRename : null,
      wallet: this.wallet.getBalance(user.id),
      privacy: this.privacy.get(user.id),
      social: { ...this.social.counts(user.id), unreadMessages: this.messages.unreadTotal(user.id) },
      club: this.clubs.badgeOf(user.id),
    };
  }

  /** Account management screen. */
  accountSummary(user: User): AccountSummaryResponse {
    const methods: SignInMethod[] = [...(this.users.passwordHashOf(user.id) ? (['password'] as const) : []), ...this.users.linkedProviders(user.id)];
    return {
      playerId: user.playerId,
      email: user.email,
      emailVerified: user.emailVerified,
      isGuest: user.isGuest,
      linkedProviders: methods,
      createdAt: user.createdAt.getTime(),
      sessionsCount: this.sessions.list(user.id).length,
      canDelete: true,
      pendingDeletion: this.pendingDeletions.get(user.id) ?? null,
    };
  }

  /**
   * Compact public identity for leaderboards and lists (progression side):
   * `null` for unknown and deleted accounts.
   */
  publicCard(userId: string): PublicCard | null {
    const u = this.users.findById(userId);
    return u ? { userId: u.id, playerId: u.playerId, username: u.username, avatar: u.avatar, level: u.level, country: u.country } : null;
  }

  update(user: User, patch: UpdateProfileRequest): ProfileMeResponse {
    // Validate everything before changing anything.
    if (patch.avatar !== undefined) this.assertAvatar(user, patch.avatar);
    if (patch.country) this.assertCountry(patch.country);
    const renaming = patch.username !== undefined && patch.username.trim() !== user.username;
    if (renaming) this.assertRename(user, patch.username!);

    let current = user;
    if (renaming) current = this.users.rename(user.id, patch.username!, new Date(this.now()));
    const fields: Parameters<UsersRepository['update']>[1] = {};
    if (patch.avatar !== undefined) fields.avatar = patch.avatar;
    if (patch.country !== undefined) fields.country = patch.country;
    if (Object.keys(fields).length) current = this.users.update(user.id, fields) ?? current;
    return this.me(current);
  }

  /** First-run profile: name (optional), avatar, country and age gate in one call. */
  setup(user: User, input: ProfileSetupRequest): ProfileMeResponse {
    if (input.birthYear !== undefined) this.assertAge(input.birthYear);
    this.assertAvatar(user, input.avatar);
    if (input.country) this.assertCountry(input.country);
    const renaming = input.username !== undefined && input.username.trim() !== user.username;
    if (renaming) this.assertRename(user, input.username!);

    if (renaming) this.users.rename(user.id, input.username!, new Date(this.now()));
    const updated = this.users.update(user.id, {
      avatar: input.avatar,
      profileCompleted: true,
      ...(input.country !== undefined && { country: input.country }),
      ...(input.birthYear !== undefined && { birthYear: input.birthYear }),
    })!;
    return this.me(updated);
  }

  usernameAvailability(raw: string, viewer?: User): UsernameAvailabilityResponse {
    const username = raw.trim();
    const problem = usernameProblem(username);
    if (problem) return { username, available: false, reason: problem };
    const mine = viewer && viewer.username.toLowerCase() === username.toLowerCase();
    if (!mine && this.users.usernameTaken(username)) return { username, available: false, reason: 'TAKEN' };
    return { username, available: true, reason: null };
  }

  avatarsFor(user: User): AvatarsResponse {
    return { selected: user.avatar, avatars: this.avatars.list(user) };
  }

  privacySettings(user: User): PrivacySettings {
    return this.privacy.get(user.id);
  }

  updatePrivacy(user: User, patch: UpdatePrivacyRequest): PrivacySettings {
    return this.privacy.update(user.id, patch);
  }

  // ----------------------------------------------------- delete & export --

  /**
   * Deletes the account: personal data is removed (the row stays,
   * anonymized, so immutable ledger rows and hand history keep a valid id),
   * every session ends, sockets close, and friends, follows, blocks, club
   * membership, tickets and bug reports go.
   */
  async deleteAccount(user: User, input: DeleteAccountRequest): Promise<void> {
    await this.confirmOwner(user, input);
    await this.deleteNow(user.id);
  }

  // ------------------------------------------- deletion with grace period --

  onModuleInit(): void {
    this.deletionSweeper = setInterval(() => this.runDueDeletions(), 10 * 60_000);
    this.deletionSweeper.unref();
  }

  onModuleDestroy(): void {
    if (this.deletionSweeper) clearInterval(this.deletionSweeper);
  }

  /**
   * Schedules deletion after DELETION_GRACE_DAYS. The player stays signed in
   * and can cancel any time before; after that the account is anonymized
   * exactly like an immediate delete. Other devices are signed out.
   */
  async scheduleDeletion(user: User, input: DeleteAccountRequest, currentSessionId?: string): Promise<DeletionScheduleView> {
    if (this.pendingDeletions.has(user.id)) {
      throw accountError(HttpStatus.CONFLICT, 'DELETION_ALREADY_SCHEDULED', 'Account deletion is already scheduled');
    }
    await this.confirmOwner(user, input);
    const now = this.now();
    const view: DeletionScheduleView = { scheduledAt: now, deleteAt: now + DELETION_GRACE_DAYS * 24 * 3_600_000 };
    this.pendingDeletions.set(user.id, view);
    for (const s of this.sessions.list(user.id)) {
      if (s.id !== currentSessionId) await this.sessions.revokeSession(user.id, s.id).catch(() => undefined);
    }
    this.deletionLog.log(`Deletion scheduled for ${user.id} at ${new Date(view.deleteAt).toISOString()}`);
    return view;
  }

  deletionStatus(user: User): DeletionScheduleView | null {
    return this.pendingDeletions.get(user.id) ?? null;
  }

  cancelDeletion(user: User): void {
    if (!this.pendingDeletions.delete(user.id)) {
      throw accountError(HttpStatus.NOT_FOUND, 'DELETION_NOT_SCHEDULED', 'No deletion is scheduled');
    }
  }

  /** Runs due deletions (every 10 min; exposed for tests). */
  async runDueDeletions(): Promise<number> {
    const now = this.now();
    let n = 0;
    for (const [userId, v] of this.pendingDeletions) {
      if (v.deleteAt > now) continue;
      this.pendingDeletions.delete(userId);
      await this.deleteNow(userId);
      n++;
    }
    return n;
  }

  private async confirmOwner(user: User, input: DeleteAccountRequest): Promise<void> {
    const hash = this.users.passwordHashOf(user.id);
    if (hash) {
      const ok = await this.hasher.verify(input.password ?? '', hash);
      if (!ok) throw accountError(HttpStatus.FORBIDDEN, 'INVALID_PASSWORD', 'Password is incorrect');
    } else if (input.confirm !== DELETE_ACCOUNT_PHRASE) {
      throw accountError(HttpStatus.BAD_REQUEST, 'CONFIRMATION_REQUIRED', `Type "${DELETE_ACCOUNT_PHRASE}" to confirm`);
    }
  }

  private async deleteNow(userId: string): Promise<void> {
    this.pendingDeletions.delete(userId);
    this.users.anonymize(userId, new Date(this.now()));
    await this.auth.logoutAll(userId);
    this.notifier.disconnectUser(userId);
  }

  exportData(user: User): AccountExport {
    const transactions: AccountExport['wallet']['transactions'] = [];
    let cursor: string | undefined;
    do {
      const page = this.wallet.listTransactions(user.id, 100, cursor);
      transactions.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    const follows = this.social.follows(user);
    return {
      exportedAt: this.now(),
      profile: this.me(user),
      sessions: this.sessions.list(user.id),
      wallet: { balance: this.wallet.getBalance(user.id).balance, transactions },
      friends: this.social.friendViews(user.id),
      following: follows.following,
      followers: follows.followers,
      blocked: this.social.blocks(user).blocked,
      club: this.clubs.badgeOf(user.id),
      reportsFiled: this.reports
        .filedBy(user.id)
        .map((r) => ({ reportId: r.reportId, targetUserId: r.targetUserId, reason: r.reason, details: r.details, createdAt: r.createdAt })),
      supportTickets: this.support.ticketsOf(user.id),
      bugReports: this.support
        .bugsOf(user.id)
        .map((b) => ({ bugId: b.bugId, createdAt: b.createdAt, appVersion: b.appVersion, device: b.device, description: b.description })),
    };
  }

  // ------------------------------------------------------------ players --

  publicProfile(viewer: User, idOrPlayerId: string): PublicPlayerProfile {
    const u = this.directory.find(idOrPlayerId);
    // Someone who blocked you looks like nobody.
    if (!u || (u.id !== viewer.id && this.social.isBlocked(viewer.id, u.id) && !this.viewerBlocked(viewer.id, u.id))) {
      throw accountError(HttpStatus.NOT_FOUND, 'PLAYER_NOT_FOUND', 'Player not found');
    }
    const counts = this.social.counts(u.id);
    const since = u.id === viewer.id ? null : this.social.friendSince(viewer.id, u.id);
    return {
      ...this.directory.summary(u),
      createdAt: u.createdAt.getTime(),
      stats: { window: 'RECENT', ...this.stats.profileStats(u.id) },
      followers: counts.followers,
      following: counts.following,
      club: this.clubs.badgeOf(u.id),
      friendship: since === null ? null : { friendsSince: since, ...this.stats.together(viewer.id, u.id) },
      relationship: this.social.relationship(viewer.id, u.id),
    };
  }

  /** Opponents from the caller's last 50 hands (practice bots excluded), newest first. */
  recentPlayers(viewer: User): RecentPlayersResponse {
    const players: RecentPlayersResponse['players'] = [];
    for (const o of this.stats.recentOpponents(viewer.id)) {
      const u = this.users.findById(o.userId);
      if (!u) continue;
      const rel = this.social.relationship(viewer.id, u.id);
      players.push({
        ...this.directory.summary(u),
        lastPlayedAt: o.lastPlayedAt,
        tableName: o.tableName,
        handsTogether: o.handsTogether,
        netVsThem: o.netVsThem,
        relationship: { friend: rel.friend, following: rel.following, blocked: rel.blocked },
      });
    }
    return { players };
  }

  search(viewer: User, q: string): PlayerSearchResponse {
    const query = q.trim();
    const candidates = looksLikePlayerId(query)
      ? [this.users.findByPlayerId(query)].filter((u): u is User => !!u)
      : this.users.searchByUsernamePrefix(query, SEARCH_LIMIT * 2);
    return {
      players: candidates
        .filter((u) => u.id === viewer.id || !this.social.isBlocked(viewer.id, u.id))
        .slice(0, SEARCH_LIMIT)
        .map((u) => this.directory.summary(u)),
    };
  }

  // ---------------------------------------------------------- internals --

  /** The viewer blocked them (the viewer still sees the profile, to unblock). */
  private viewerBlocked(viewerId: string, otherId: string): boolean {
    return this.social.relationship(viewerId, otherId).blocked;
  }

  private assertAvatar(user: User, avatarId: string): void {
    if (!this.avatars.find(avatarId)) throw accountError(HttpStatus.BAD_REQUEST, 'AVATAR_UNKNOWN', 'Unknown avatar');
    if (!this.avatars.isAvatarUnlocked(user, avatarId)) throw accountError(HttpStatus.FORBIDDEN, 'AVATAR_LOCKED', 'Avatar is locked');
  }

  private assertCountry(code: string): void {
    if (!isCountryCode(code)) throw accountError(HttpStatus.BAD_REQUEST, 'COUNTRY_UNKNOWN', 'Unknown country code');
  }

  /**
   * Only the year is known, so a player counts as 13 only once they surely
   * are: born in a year at least 14 years ago (`currentYear - birthYear - 1 >= 13`).
   */
  private assertAge(birthYear: number): void {
    const year = new Date(this.now()).getUTCFullYear();
    if (birthYear > year) throw new BadRequestException('Invalid birth year');
    if (year - birthYear - 1 < MIN_PLAYER_AGE) {
      throw accountError(HttpStatus.BAD_REQUEST, 'AGE_RESTRICTED', `You must be at least ${MIN_PLAYER_AGE} to play`);
    }
  }

  private assertRename(user: User, raw: string): void {
    const name = raw.trim();
    const problem = usernameProblem(name);
    if (problem) {
      const message = { INVALID: 'Username must be 3-24 letters, digits or underscores', RESERVED: 'That username is reserved', PROFANITY: 'That username is not allowed' }[problem];
      throw accountError(HttpStatus.BAD_REQUEST, `USERNAME_${problem}`, message);
    }
    const next = user.usernameChangedAt ? user.usernameChangedAt.getTime() + RENAME_COOLDOWN_MS : 0;
    if (next > this.now()) {
      throw accountError(HttpStatus.BAD_REQUEST, 'USERNAME_CHANGE_COOLDOWN', `You can change your username once every ${USERNAME_RULES.renameCooldownDays} days`, {
        retryAt: next,
      });
    }
    if (name.toLowerCase() !== user.username.toLowerCase() && this.users.usernameTaken(name)) {
      throw accountError(HttpStatus.CONFLICT, 'USERNAME_TAKEN', 'Username is taken');
    }
  }
}
