import { HttpException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  AdminBugItem,
  AdminClubDetail,
  AdminClubItem,
  AdminLiveEvent,
  AdminNewsItem,
  AdminTicketDetail,
  AdminTicketItem,
  AdminTicketStatus,
  BannerView,
  BroadcastRequest,
  BroadcastView,
  CreateEventRequest,
  DailyLadderView,
  MissionsPoolView,
  Page,
  UpsertBannerRequest,
  UpsertNewsRequest,
} from '../../contracts/admin.contracts.js';
import type { LiveEvent } from '../../contracts/progression.contracts.js';
import { ClubChatService } from '../clubs/club-chat.service.js';
import { ClubsService } from '../clubs/clubs.service.js';
import { LiveOpsService } from '../liveops/liveops.module.js';
import { BannersService } from '../lobby/banners.service.js';
import { NewsService } from '../lobby/news.service.js';
import { DAILY_COUNT, DAILY_POOL, WEEKLY_COUNT, WEEKLY_POOL, type MissionTemplate } from '../missions/missions.catalog.js';
import { PurchasesService } from '../purchases/purchases.service.js';
import { NotificationBus } from '../realtime/notification-bus.js';
import { RewardsService, STREAK_LADDER } from '../rewards/rewards.module.js';
import { SupportService, type AdminTicket } from '../support/support.service.js';
import { UserActivityService } from '../users/user-activity.service.js';
import { UsersRepository } from '../users/users.repository.js';
import { AdminAuditService } from './core/admin-audit.service.js';
import { auditActor, type AdminPrincipal } from './core/admin-auth.guard.js';
import { AdminUsersRepository } from './core/admin-users.repository.js';
import { paginate } from './core/pagination.js';

export const BROADCAST_MIN_GAP_MS = 5 * 60_000;
export const BROADCASTS_PER_DAY = 10;
const DAY = 86_400_000;

@Injectable()
export class AdminCommunityService {
  private readonly broadcasts: BroadcastView[] = [];
  now: () => number = Date.now;

  constructor(
    private readonly users: UsersRepository,
    private readonly activity: UserActivityService,
    private readonly clubs: ClubsService,
    private readonly clubChat: ClubChatService,
    private readonly rewards: RewardsService,
    private readonly liveops: LiveOpsService,
    private readonly news: NewsService,
    private readonly banners: BannersService,
    private readonly purchases: PurchasesService,
    private readonly support: SupportService,
    private readonly admins: AdminUsersRepository,
    private readonly bus: NotificationBus,
    private readonly audit: AdminAuditService,
  ) {}

  private username(userId: string | null): string | null {
    return userId ? (this.users.findAnyIncludingDeleted(userId)?.username ?? null) : null;
  }

  // --------------------------------------------------------------- clubs --

  listClubs(q: { limit: number; cursor?: string; q?: string }): Page<AdminClubItem> {
    const rows = this.clubs.adminList(q.q).map((c) => ({
      clubId: c.clubId,
      name: c.name,
      tag: c.tag,
      description: c.description,
      visibility: c.visibility,
      memberCount: c.memberCount,
      ownerId: c.ownerId,
      ownerUsername: this.username(c.ownerId),
      createdAt: c.createdAt,
    }));
    return paginate(rows, q.limit, q.cursor, (c) => c.clubId);
  }

  clubDetail(clubId: string): AdminClubDetail {
    const c = this.clubs.adminDetail(clubId);
    const chat = this.clubChat.adminRecent(clubId, 50);
    const msg = (m: (typeof chat.messages)[number]) => ({
      messageId: m.id,
      seq: m.seq,
      kind: m.kind,
      fromId: m.fromId,
      fromUsername: this.username(m.fromId),
      text: m.text,
      deleted: m.deleted,
      createdAt: m.createdAt,
    });
    const pinned = chat.pinnedId ? chat.messages.find((m) => m.id === chat.pinnedId) : undefined;
    return {
      clubId: c.clubId,
      name: c.name,
      tag: c.tag,
      description: c.description,
      visibility: c.visibility,
      memberCount: c.memberCount,
      ownerId: c.ownerId,
      ownerUsername: this.username(c.ownerId),
      createdAt: c.createdAt,
      members: c.members.map((m) => ({ ...m, username: this.username(m.userId) ?? 'deleted' })),
      pinned: pinned ? msg(pinned) : null,
      recentMessages: chat.messages.map(msg),
    };
  }

  deleteClub(admin: AdminPrincipal, clubId: string, reason: string): void {
    const c = this.clubs.adminDetail(clubId);
    this.clubs.adminDelete(clubId);
    this.audit.record(auditActor(admin), { action: 'CLUB_DELETE', targetType: 'CLUB', targetId: clubId, reason, before: { name: c.name, tag: c.tag, members: c.memberCount, ownerId: c.ownerId } });
  }

  removeMember(admin: AdminPrincipal, clubId: string, userId: string, reason: string): void {
    this.clubs.adminRemoveMember(clubId, userId);
    this.audit.record(auditActor(admin), { action: 'CLUB_REMOVE_MEMBER', targetType: 'CLUB', targetId: clubId, reason, after: { removedUserId: userId } });
  }

  clearPin(admin: AdminPrincipal, clubId: string, reason: string): void {
    this.clubs.adminDetail(clubId); // 404 for an unknown club
    const was = this.clubChat.adminClearPin(clubId);
    this.audit.record(auditActor(admin), { action: 'CLUB_CLEAR_PIN', targetType: 'CLUB', targetId: clubId, reason, before: { pinnedMessageId: was } });
  }

  deleteMessage(admin: AdminPrincipal, clubId: string, messageId: string, reason: string): void {
    this.clubs.adminDetail(clubId);
    const original = this.clubChat.adminRecent(clubId, 10_000).messages.find((m) => m.id === messageId);
    this.clubChat.adminDeleteMessage(clubId, messageId);
    this.audit.record(auditActor(admin), {
      action: 'CLUB_DELETE_MESSAGE',
      targetType: 'CLUB',
      targetId: clubId,
      reason,
      before: { messageId, fromId: original?.fromId ?? null, text: original?.text ?? null },
    });
  }

  // ------------------------------------------------------------- rewards --

  ladder(): DailyLadderView {
    return { ladder: this.rewards.ladder(), defaultLadder: [...STREAK_LADDER], ...this.rewards.ladderMeta };
  }

  setLadder(admin: AdminPrincipal, ladder: number[], reason: string): DailyLadderView {
    const before = this.rewards.ladder();
    this.rewards.setLadder(ladder, admin.email, this.now());
    this.audit.record(auditActor(admin), { action: 'REWARDS_LADDER_UPDATE', targetType: 'REWARDS', targetId: 'daily-ladder', reason, before: { ladder: before }, after: { ladder } });
    return this.ladder();
  }

  missions(): MissionsPoolView {
    const view = (m: MissionTemplate) => ({ id: m.id, period: m.period, title: m.title, description: m.description, target: m.target, chips: m.chips, xp: m.xp, cosmetics: m.cosmetics ?? [] });
    return { dailyPerPlayer: DAILY_COUNT, weeklyPerPlayer: WEEKLY_COUNT, daily: DAILY_POOL.map(view), weekly: WEEKLY_POOL.map(view), chipMultiplier: this.liveops.missionChipMultiplier() };
  }

  private eventView(e: LiveEvent, now: number): AdminLiveEvent {
    return {
      ...e,
      effects: { ...e.effects },
      state: e.startsAt <= now && now < e.endsAt ? 'ACTIVE' : e.startsAt > now ? 'UPCOMING' : 'ENDED',
      source: this.liveops.isAdminEvent(e.id) ? 'ADMIN' : 'BUILT_IN',
    };
  }

  events(): { items: AdminLiveEvent[] } {
    const now = this.now();
    return { items: this.liveops.all(now).map((e) => this.eventView(e, now)).sort((a, b) => a.startsAt - b.startsAt) };
  }

  createEvent(admin: AdminPrincipal, input: CreateEventRequest): AdminLiveEvent {
    const e: LiveEvent = { id: `admin-${randomUUID()}`, title: input.title, description: input.description, startsAt: input.startsAt, endsAt: input.endsAt, effects: { ...input.effects } };
    this.liveops.addEvent(e);
    this.audit.record(auditActor(admin), { action: 'EVENT_CREATE', targetType: 'EVENT', targetId: e.id, reason: input.reason ?? null, after: { ...e } as Record<string, unknown> });
    return this.eventView(e, this.now());
  }

  endEvent(admin: AdminPrincipal, id: string, reason: string): AdminLiveEvent {
    const now = this.now();
    const before = this.liveops.all(now).find((e) => e.id === id);
    const after = this.liveops.endEvent(id, now);
    if (!before || !after) throw new NotFoundException('Event not found');
    this.audit.record(auditActor(admin), { action: 'EVENT_END', targetType: 'EVENT', targetId: id, reason, before: { endsAt: before.endsAt }, after: { endsAt: after.endsAt } });
    return this.eventView(after, now);
  }

  // ------------------------------------------------------------- content --

  private newsView(n: Omit<AdminNewsItem, 'state'>, now: number): AdminNewsItem {
    return { ...n, state: n.publishedAt > now ? 'SCHEDULED' : n.expiresAt !== null && n.expiresAt <= now ? 'EXPIRED' : 'LIVE' };
  }

  newsList(): { items: AdminNewsItem[] } {
    const now = this.now();
    return { items: this.news.listAll().map((n) => this.newsView(n, now)) };
  }

  createNews(admin: AdminPrincipal, input: UpsertNewsRequest): AdminNewsItem {
    const n = this.news.create(input);
    this.audit.record(auditActor(admin), { action: 'NEWS_CREATE', targetType: 'NEWS', targetId: n.id, after: { title: n.title, category: n.category, publishedAt: n.publishedAt } });
    return this.newsView(n, this.now());
  }

  updateNews(admin: AdminPrincipal, id: string, patch: Partial<UpsertNewsRequest>): AdminNewsItem {
    const prior = this.news.find(id);
    if (!prior) throw new NotFoundException('Announcement not found');
    const before = { ...prior };
    const n = this.news.update(id, patch);
    this.audit.record(auditActor(admin), { action: 'NEWS_UPDATE', targetType: 'NEWS', targetId: id, before: pick(before, Object.keys(patch)), after: pick(n, Object.keys(patch)) });
    return this.newsView(n, this.now());
  }

  deleteNews(admin: AdminPrincipal, id: string): void {
    const n = this.news.remove(id);
    this.audit.record(auditActor(admin), { action: 'NEWS_DELETE', targetType: 'NEWS', targetId: id, before: { title: n.title, category: n.category } });
  }

  bannerList(): { items: BannerView[] } {
    return { items: this.banners.list() };
  }

  createBanner(admin: AdminPrincipal, input: UpsertBannerRequest): BannerView {
    const b = this.banners.create(input);
    this.audit.record(auditActor(admin), { action: 'BANNER_CREATE', targetType: 'BANNER', targetId: b.bannerId, after: { ...b } as Record<string, unknown> });
    return b;
  }

  updateBanner(admin: AdminPrincipal, id: string, patch: Partial<UpsertBannerRequest>): BannerView {
    const { before, after } = this.banners.update(id, patch);
    this.audit.record(auditActor(admin), { action: 'BANNER_UPDATE', targetType: 'BANNER', targetId: id, before: pick(before, Object.keys(patch)), after: pick(after, Object.keys(patch)) });
    return after;
  }

  deleteBanner(admin: AdminPrincipal, id: string): void {
    const b = this.banners.remove(id);
    this.audit.record(auditActor(admin), { action: 'BANNER_DELETE', targetType: 'BANNER', targetId: id, before: { title: b.title } });
  }

  broadcastList(): { items: BroadcastView[] } {
    return { items: this.broadcasts.slice().reverse() };
  }

  /** Inbox + push to everyone (or a platform / VIP segment). 1 per 5 min, 10 per day. */
  broadcast(admin: AdminPrincipal, input: BroadcastRequest): BroadcastView {
    const now = this.now();
    const last = this.broadcasts[this.broadcasts.length - 1];
    const today = this.broadcasts.filter((b) => now - b.at < DAY).length;
    if ((last && now - last.at < BROADCAST_MIN_GAP_MS) || today >= BROADCASTS_PER_DAY) {
      throw new HttpException(
        { statusCode: 429, code: 'BROADCAST_RATE_LIMITED', message: `At most one broadcast every 5 minutes and ${BROADCASTS_PER_DAY} a day`, retryAt: last ? last.at + BROADCAST_MIN_GAP_MS : null },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const segment = input.segment ?? {};
    let recipients = 0;
    for (const u of this.users.activeUsers()) {
      if (segment.platform) {
        const v = this.activity.view(u);
        if ((v.lastLoginPlatform ?? v.signupPlatform) !== segment.platform) continue;
      }
      if (segment.vip !== undefined && this.purchases.vipStatus(u.id).active !== segment.vip) continue;
      this.bus.notify(u.id, { type: 'ANNOUNCEMENT', category: 'NEWS', title: input.title, body: input.body, data: input.deepLink ? { deepLink: input.deepLink } : undefined });
      recipients++;
    }
    const view: BroadcastView = { broadcastId: randomUUID(), title: input.title, body: input.body, segment, recipients, by: admin.email, at: now };
    this.broadcasts.push(view);
    if (this.broadcasts.length > 500) this.broadcasts.shift();
    this.audit.record(auditActor(admin), { action: 'BROADCAST_SEND', targetType: 'BROADCAST', targetId: view.broadcastId, reason: input.reason, after: { title: input.title, segment, recipients } });
    return view;
  }

  // ------------------------------------------------------------- support --

  private ticketItem(t: AdminTicket): AdminTicketDetail {
    const assignee = t.assignedTo ? this.admins.findById(t.assignedTo) : null;
    return {
      ticketId: t.ticketId,
      userId: t.userId,
      username: this.username(t.userId),
      category: t.category,
      subject: t.subject,
      status: t.status,
      assignedTo: assignee ? { adminId: assignee.id, email: assignee.email } : null,
      messages: t.messages.length,
      lastMessageFrom: t.messages[t.messages.length - 1]?.from ?? 'PLAYER',
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      thread: t.messages.map((m) => ({ ...m })),
    };
  }

  tickets(q: { limit: number; cursor?: string; status?: AdminTicketStatus; category?: string; assignee?: string; q?: string }): Page<AdminTicketItem> {
    const needle = q.q?.trim().toLowerCase();
    const rows = this.support
      .adminTickets()
      .filter(
        (t) =>
          (!q.status || t.status === q.status) &&
          (!q.category || t.category === q.category) &&
          (!q.assignee || (q.assignee === 'none' ? t.assignedTo === null : t.assignedTo === q.assignee)) &&
          (!needle || t.subject.toLowerCase().includes(needle) || t.userId === q.q || t.ticketId === q.q),
      )
      .map((t) => {
        const { thread: _thread, ...item } = this.ticketItem(t);
        return item;
      });
    return paginate(rows, q.limit, q.cursor, (t) => t.ticketId);
  }

  private requireTicket(id: string): AdminTicket {
    const t = this.support.adminTicket(id);
    if (!t) throw new NotFoundException('Ticket not found');
    return t;
  }

  ticket(id: string): AdminTicketDetail {
    return this.ticketItem(this.requireTicket(id));
  }

  reply(admin: AdminPrincipal, id: string, text: string, status: AdminTicketStatus = 'ANSWERED'): AdminTicketDetail {
    const before = this.requireTicket(id);
    this.support.answer(id, text, status);
    const after = this.requireTicket(id);
    this.bus.notify(after.userId, { type: 'SUPPORT_REPLY', category: 'SYSTEM', title: 'Support replied', body: `Re: ${after.subject}`, data: { ticketId: id } });
    this.audit.record(auditActor(admin), { action: 'TICKET_REPLY', targetType: 'TICKET', targetId: id, before: { status: before.status }, after: { status: after.status, length: text.length } });
    return this.ticketItem(after);
  }

  setTicketStatus(admin: AdminPrincipal, id: string, status: AdminTicketStatus): AdminTicketDetail {
    const before = this.requireTicket(id);
    const after = this.support.setStatus(id, status)!;
    this.audit.record(auditActor(admin), { action: 'TICKET_STATUS', targetType: 'TICKET', targetId: id, before: { status: before.status }, after: { status } });
    return this.ticketItem(after);
  }

  assign(admin: AdminPrincipal, id: string, adminId: string | null): AdminTicketDetail {
    const before = this.requireTicket(id);
    if (adminId) {
      const target = this.admins.findById(adminId);
      if (!target || !target.active) throw new NotFoundException('Admin not found');
    }
    const after = this.support.assign(id, adminId)!;
    this.audit.record(auditActor(admin), { action: 'TICKET_ASSIGN', targetType: 'TICKET', targetId: id, before: { assignedTo: before.assignedTo }, after: { assignedTo: adminId } });
    return this.ticketItem(after);
  }

  bugs(q: { limit: number; cursor?: string }): Page<AdminBugItem> {
    const rows = this.support.listBugs().map((b) => ({
      bugId: b.bugId,
      userId: b.userId,
      username: this.username(b.userId),
      appVersion: b.appVersion,
      device: b.device,
      description: b.description,
      hasLogs: !!b.logs,
      logs: b.logs,
      createdAt: b.createdAt,
    }));
    return paginate(rows, q.limit, q.cursor, (b) => b.bugId);
  }
}

function pick(obj: object, keys: string[]): Record<string, unknown> {
  const o = obj as Record<string, unknown>;
  return Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]));
}
