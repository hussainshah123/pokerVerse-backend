import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomInt, randomUUID } from 'node:crypto';
import type {
  AdminLedgerEntry,
  AdminPlayerDetail,
  AdminPlayerListItem,
  AdminPlayerStatus,
  AdminReportItem,
  AdminSuspensionView,
  Page,
  PlayerActionResponse,
  PlayerSearchQuery,
  SupportNote,
} from '../../contracts/admin.contracts.js';
import { AuthService } from '../auth/auth.service.js';
import { SessionsService } from '../auth/sessions.service.js';
import { ClubsService } from '../clubs/clubs.service.js';
import { ProgressionService } from '../progression/progression.service.js';
import { PurchasesService } from '../purchases/purchases.service.js';
import { NotificationBus } from '../realtime/notification-bus.js';
import { ReportsService, type PlayerReport } from '../social/reports.service.js';
import { SocialGraph } from '../social/social-graph.js';
import { SupportService } from '../support/support.service.js';
import { PresenceService } from '../tables/presence.service.js';
import { TablesService } from '../tables/tables.service.js';
import { TournamentsService } from '../tournaments/tournaments.service.js';
import { SuspensionsService, type SuspensionRecord } from '../users/suspensions.service.js';
import { UserActivityService } from '../users/user-activity.service.js';
import { UsersRepository, type User } from '../users/users.repository.js';
import { WalletService } from '../wallet/wallet.service.js';
import { AdminAuditService } from './core/admin-audit.service.js';
import { auditActor, emailFor, type AdminPrincipal } from './core/admin-auth.guard.js';
import { paginate } from './core/pagination.js';

type Category = 'CHEATING' | 'COLLUSION' | 'ABUSIVE_CHAT' | 'BAD_NAME' | 'SPAM' | 'FRAUD' | 'OTHER';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_NOTES_PER_PLAYER = 200;

@Injectable()
export class AdminPlayersService {
  private readonly notes = new Map<string, SupportNote[]>();

  constructor(
    private readonly users: UsersRepository,
    private readonly activity: UserActivityService,
    private readonly suspensions: SuspensionsService,
    private readonly wallet: WalletService,
    private readonly purchases: PurchasesService,
    private readonly sessions: SessionsService,
    private readonly auth: AuthService,
    private readonly progression: ProgressionService,
    private readonly clubs: ClubsService,
    private readonly graph: SocialGraph,
    private readonly reports: ReportsService,
    private readonly support: SupportService,
    private readonly tables: TablesService,
    private readonly tournaments: TournamentsService,
    private readonly presence: PresenceService,
    private readonly bus: NotificationBus,
    private readonly audit: AdminAuditService,
  ) {}

  statusOf(u: User): AdminPlayerStatus {
    if (u.status === 'DELETED') return 'DELETED';
    if (u.status === 'ACTIVE') return 'ACTIVE';
    const rec = this.suspensions.active(u.id);
    if (!rec) return this.users.statusOf(u.id) === 'SUSPENDED' ? 'SUSPENDED' : 'ACTIVE';
    return rec.until === null ? 'BANNED' : 'SUSPENDED';
  }

  item(admin: AdminPrincipal, u: User): AdminPlayerListItem {
    return {
      userId: u.id,
      playerId: u.playerId,
      username: u.username,
      email: emailFor(admin, u.email),
      emailVerified: u.emailVerified,
      isGuest: u.isGuest,
      status: this.statusOf(u),
      vip: this.purchases.vipStatus(u.id).active,
      level: u.level,
      balance: this.wallet.getBalance(u.id).balance,
      country: u.country ?? this.activity.countryOf(u.id),
      online: this.presence.isOnline(u.id),
      createdAt: u.createdAt.getTime(),
      ...this.activity.view(u),
    };
  }

  search(admin: AdminPrincipal, q: PlayerSearchQuery & { limit: number }): Page<AdminPlayerListItem> {
    const needle = q.q?.trim();
    const lower = needle?.toLowerCase();
    const matches = (u: User): boolean => {
      if (!needle) return true;
      if (UUID.test(needle)) return u.id === needle.toLowerCase();
      if (/^PV-/i.test(needle)) return u.playerId === needle.toUpperCase();
      return u.username.toLowerCase().includes(lower!) || (!!u.email && u.email.includes(lower!));
    };
    const items = [...this.users.allUsers()]
      .filter(matches)
      .map((u) => this.item(admin, u))
      .filter(
        (p) =>
          (!q.platform || p.signupPlatform === q.platform) &&
          (!q.method || p.signupMethod === q.method) &&
          (!q.status || p.status === q.status) &&
          (q.guest === undefined || p.isGuest === q.guest) &&
          (q.vip === undefined || p.vip === q.vip) &&
          (!q.country || p.country === q.country),
      );
    const sort = q.sort ?? 'createdAt';
    items.sort((a, b) =>
      sort === 'balance' ? b.balance - a.balance : sort === 'lastSeenAt' ? (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0) : b.createdAt - a.createdAt,
    );
    return paginate(items, q.limit, q.cursor, (p) => p.userId);
  }

  private require(userId: string): User {
    const u = this.users.findAnyIncludingDeleted(userId);
    if (!u) throw new NotFoundException('Player not found');
    return u;
  }

  private requireLive(userId: string): User {
    const u = this.require(userId);
    if (u.status === 'DELETED') throw new ConflictException({ statusCode: 409, message: 'This account was deleted', code: 'PLAYER_DELETED' });
    return u;
  }

  suspensionView(r: SuspensionRecord): AdminSuspensionView {
    return {
      suspensionId: r.suspensionId,
      category: r.category,
      reason: r.reason,
      startedAt: r.startedAt,
      until: r.until,
      permanent: r.until === null,
      by: r.by,
      liftedAt: r.liftedAt,
      liftReason: r.liftReason,
      appealStatus: r.appeal?.status ?? null,
    };
  }

  detail(admin: AdminPrincipal, userId: string): AdminPlayerDetail {
    const u = this.require(userId);
    const summary = this.wallet.summary(u.id);
    const recent: AdminLedgerEntry[] = this.wallet.feed({ userId: u.id }).slice(0, 20);
    const vip = this.purchases.vipStatus(u.id);
    let progression: AdminPlayerDetail['progression'] = null;
    try {
      const p = this.progression.me(u.id);
      progression = {
        level: p.level,
        xp: p.xp,
        handsPlayed: p.stats.handsPlayed,
        handsWon: p.stats.handsWon,
        tournamentsPlayed: this.tournaments.allTournaments().filter((t) => t.entrants.has(u.id)).length,
      };
    } catch {
      progression = null;
    }
    const badge = this.clubs.badgeOf(u.id);
    const report = (r: PlayerReport): AdminReportItem => ({
      reportId: r.reportId,
      reporterId: r.reporterId,
      targetUserId: r.targetUserId,
      reason: r.reason,
      details: r.details,
      status: r.status,
      createdAt: r.createdAt,
    });
    return {
      player: {
        ...this.item(admin, u),
        avatar: u.avatar,
        birthYear: u.birthYear,
        profileCompleted: u.profileCompleted,
        usernameChangedAt: u.usernameChangedAt?.getTime() ?? null,
        linkedProviders: this.users.linkedProviders(u.id),
        hasPassword: this.users.hasPassword(u.id),
      },
      sessions: this.sessions.list(u.id).map((s) => ({ id: s.id, deviceName: s.deviceName, method: s.method, createdAt: s.createdAt, lastUsedAt: s.lastUsedAt })),
      wallet: {
        balance: summary.balance,
        chipDebt: summary.chipDebt,
        lifetimePurchasedChips: summary.lifetimePurchasedChips,
        lifetimeRewardChips: summary.lifetimeRewardChips,
        recent,
      },
      purchases: this.purchases.history(u.id).map((p) => ({ ...p, userId: u.id, username: u.username })),
      vip: { active: vip.active, productId: vip.productId, expiresAt: vip.expiresAt },
      progression,
      club: badge ? { clubId: badge.clubId, name: badge.name, tag: badge.tag, role: badge.role ?? 'MEMBER' } : null,
      friendsCount: this.graph.friendCount(u.id),
      tables: this.tables.tablesOf(u.id).map((t) => ({ tableId: t.id, name: t.config.name, kind: t.config.kind, seat: t.seatOf(u.id)! })),
      reportsAgainst: this.reports.list({ targetUserId: u.id }).map(report),
      reportsFiled: this.reports.filedBy(u.id).map(report),
      suspensions: this.suspensions.history(u.id).map((r) => this.suspensionView(r)),
      notes: (this.notes.get(u.id) ?? []).slice().reverse(),
      tickets: this.support.ticketsOf(u.id).map((t) => ({ ticketId: t.ticketId, subject: t.subject, status: t.status, updatedAt: t.updatedAt })),
    };
  }

  // ------------------------------------------------------------- actions --

  suspend(admin: AdminPrincipal, userId: string, input: { reason: string; durationHours: number | null; category?: Category }): PlayerActionResponse {
    const u = this.requireLive(userId);
    const before = this.statusOf(u);
    const rec = this.suspensions.suspend({
      userId,
      category: input.category ?? 'OTHER',
      reason: input.reason,
      durationHours: input.durationHours,
      by: admin.email,
    });
    const action = input.durationHours === null ? 'BAN' : 'SUSPEND';
    const status = this.statusOf(this.require(userId));
    this.audit.record(auditActor(admin), {
      action: `PLAYER_${action}`,
      targetType: 'PLAYER',
      targetId: userId,
      reason: input.reason,
      before: { status: before },
      after: { status, until: rec.until, category: rec.category, suspensionId: rec.suspensionId },
    });
    return { userId, action, status, suspension: this.suspensionView(rec) };
  }

  unsuspend(admin: AdminPrincipal, userId: string, reason: string): PlayerActionResponse {
    const u = this.requireLive(userId);
    const before = this.statusOf(u);
    const rec = this.suspensions.lift(userId, reason);
    if (!rec) throw new ConflictException({ statusCode: 409, message: 'Player is not suspended', code: 'NOT_SUSPENDED' });
    const status = this.statusOf(this.require(userId));
    this.audit.record(auditActor(admin), { action: 'PLAYER_UNSUSPEND', targetType: 'PLAYER', targetId: userId, reason, before: { status: before }, after: { status } });
    return { userId, action: 'UNSUSPEND', status, suspension: this.suspensionView(rec) };
  }

  async logout(admin: AdminPrincipal, userId: string, reason: string): Promise<PlayerActionResponse> {
    const u = this.requireLive(userId);
    const sessions = this.sessions.list(userId).length;
    await this.auth.logoutAll(userId);
    this.audit.record(auditActor(admin), { action: 'PLAYER_LOGOUT', targetType: 'PLAYER', targetId: userId, reason, before: { sessions }, after: { sessions: 0 } });
    return { userId, action: 'LOGOUT', status: this.statusOf(u) };
  }

  /** Renames to `Player#####` (offensive or impersonating names). */
  resetUsername(admin: AdminPrincipal, userId: string, reason: string): PlayerActionResponse {
    const u = this.requireLive(userId);
    let name: string;
    do name = `Player${randomInt(10_000, 99_999)}`;
    while (this.users.usernameTaken(name));
    const after = this.users.rename(userId, name, new Date());
    this.bus.notify(userId, {
      type: 'USERNAME_RESET',
      category: 'SYSTEM',
      title: 'Your username was changed',
      body: `A moderator reset your username to ${name}. You can pick a new one in your profile.`,
    });
    this.audit.record(auditActor(admin), { action: 'PLAYER_RESET_USERNAME', targetType: 'PLAYER', targetId: userId, reason, before: { username: u.username }, after: { username: after.username } });
    return { userId, action: 'RESET_USERNAME', status: this.statusOf(after), username: after.username };
  }

  addNote(admin: AdminPrincipal, userId: string, text: string, at = Date.now()): SupportNote {
    this.require(userId);
    const note: SupportNote = { id: randomUUID(), userId, text, by: admin.email, at };
    const list = this.notes.get(userId) ?? [];
    list.push(note);
    if (list.length > MAX_NOTES_PER_PLAYER) list.shift();
    this.notes.set(userId, list);
    this.audit.record(auditActor(admin), { action: 'PLAYER_NOTE', targetType: 'PLAYER', targetId: userId, after: { noteId: note.id } });
    return note;
  }

  usernameOf(userId: string): string | null {
    return this.users.findAnyIncludingDeleted(userId)?.username ?? null;
  }
}
