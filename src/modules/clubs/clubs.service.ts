import { BadRequestException, HttpStatus, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Subject, type Subscription } from 'rxjs';
import {
  CLUB_MAX_MEMBERS,
  type ClubBadge,
  type ClubDetail,
  type ClubIcon,
  type ClubJoinRequestView,
  type ClubLeaderboardEntry,
  type ClubLeaderboardResponse,
  type ClubMemberDetail,
  type ClubMemberView,
  type ClubStatsResponse,
  type ClubStatsWindow,
  type ClubSystemEvent,
  type ClubRole,
  type ClubsLeaderboardResponse,
  type ClubSummary,
  type CreateClubRequest,
  type JoinClubResponse,
  type UpdateClubRequest,
} from '../../contracts/accounts.contracts.js';
import { accountError } from '../../common/account-errors.js';
import { NotificationBus } from '../realtime/notification-bus.js';
import { PlayerDirectory } from '../social/player-directory.service.js';
import { PrivacyService } from '../social/privacy.service.js';
import { containsProfanity } from '../users/username-policy.js';
import { UsersRepository, type User } from '../users/users.repository.js';
import { HandStatsService, WEEK_MS } from './hand-stats.service.js';

const RANK: Record<ClubRole, number> = { OWNER: 4, ADMIN: 3, MODERATOR: 2, MEMBER: 1 };
const MAX_PENDING_REQUESTS = 100;

interface Membership {
  role: ClubRole;
  joinedAt: number;
  /** Last club chat message. */
  lastChatAt: number | null;
}

/** Membership changes, for club chat system messages. `DISSOLVED` drops the club's chat. */
export interface ClubEvent {
  clubId: string;
  type: ClubSystemEvent | 'DISSOLVED';
  userId: string;
  role: ClubRole | null;
}

export type MemberSort = 'role' | 'online' | 'activity';
const DAY_MS = 24 * 60 * 60 * 1000;
const XP_PER_HAND = 10;

/** Level L starts at 100 * (L-1)^2 XP. */
export function clubLevel(xp: number): { level: number; xp: number; levelStartXp: number; nextLevelXp: number } {
  const level = Math.floor(Math.sqrt(xp / 100)) + 1;
  return { level, xp, levelStartXp: 100 * (level - 1) ** 2, nextLevelXp: 100 * level ** 2 };
}

interface Club {
  id: string;
  name: string;
  tag: string;
  description: string;
  icon: ClubIcon;
  visibility: 'PUBLIC' | 'PRIVATE';
  ownerId: string;
  createdAt: number;
  members: Map<string, Membership>;
  requests: Map<string, number>;
}

const notFound = () => accountError(HttpStatus.NOT_FOUND, 'CLUB_NOT_FOUND', 'Club not found');
const insufficient = () => accountError(HttpStatus.FORBIDDEN, 'INSUFFICIENT_ROLE', 'Your club role does not allow that');

/**
 * Clubs (spec §14.2): one club per player, at most 50 members.
 *
 * Permission matrix (everyone acts only on lower roles, assigns only lower roles):
 * - OWNER: everything, incl. transferring ownership (assign OWNER) and deleting the club.
 * - ADMIN: edit club info, see/approve/reject join requests, kick and promote/demote MEMBER/MODERATOR, pin chat.
 * - MODERATOR: delete chat messages, mute members (ClubChatService).
 * - MEMBER: chat.
 * Rankings use non-cash game metrics: virtual chips won this week.
 */
@Injectable()
export class ClubsService implements OnModuleInit, OnModuleDestroy {
  private readonly clubs = new Map<string, Club>();
  private readonly byName = new Map<string, string>();
  private readonly byTag = new Map<string, string>();
  private readonly memberOf = new Map<string, string>();
  private readonly byRequestKey = new Map<string, string>();
  private sub?: Subscription;
  /** Joins, leaves, kicks, role changes, dissolutions. */
  readonly events = new Subject<ClubEvent>();
  now: () => number = Date.now;

  constructor(
    private readonly users: UsersRepository,
    private readonly directory: PlayerDirectory,
    private readonly privacy: PrivacyService,
    private readonly stats: HandStatsService,
    private readonly bus: NotificationBus,
  ) {}

  onModuleInit(): void {
    this.sub = this.users.deletions.subscribe((id) => this.forgetUser(id));
  }

  onModuleDestroy(): void {
    this.sub?.unsubscribe();
    this.events.complete();
  }

  // ------------------------------------------------------------ queries --

  /** The player's club badge (with role), or `null`. */
  badgeOf(userId: string): ClubBadge | null {
    const id = this.memberOf.get(userId);
    const c = id ? this.clubs.get(id) : undefined;
    return c ? { ...badge(c), role: c.members.get(userId)!.role } : null;
  }

  search(q: string | undefined, limit: number): ClubSummary[] {
    const needle = q?.trim().toLowerCase();
    return [...this.clubs.values()]
      .filter((c) => !needle || c.name.toLowerCase().includes(needle) || c.tag.toLowerCase() === needle)
      .sort((a, b) => b.members.size - a.members.size || a.name.localeCompare(b.name))
      .slice(0, limit)
      .map((c) => summary(c));
  }

  detail(viewer: User, clubId: string): ClubDetail {
    const c = this.get(clubId);
    const myRole = c.members.get(viewer.id)?.role ?? null;
    const members: ClubMemberView[] = [];
    for (const [id, m] of c.members) {
      const u = this.users.findById(id);
      if (u) members.push({ ...this.directory.summary(u), role: m.role, joinedAt: m.joinedAt });
    }
    members.sort((a, b) => RANK[b.role] - RANK[a.role] || Number(b.online === true) - Number(a.online === true) || a.joinedAt - b.joinedAt);
    const owner = this.users.findById(c.ownerId);
    return {
      ...summary(c),
      owner: owner ? this.directory.summary(owner) : members[0],
      members,
      myRole,
      myRequestPending: c.requests.has(viewer.id),
      pendingRequests: myRole && RANK[myRole] >= RANK.ADMIN ? c.requests.size : null,
    };
  }

  requests(actor: User, clubId: string): ClubJoinRequestView[] {
    const c = this.get(clubId);
    this.requireRank(c, actor.id, 'ADMIN');
    const out: ClubJoinRequestView[] = [];
    for (const [id, at] of c.requests) {
      const u = this.users.findById(id);
      if (u) out.push({ player: this.directory.summary(u), requestedAt: at });
    }
    return out.sort((a, b) => a.requestedAt - b.requestedAt);
  }

  // ----------------------------------------------------------- commands --

  create(owner: User, input: CreateClubRequest): ClubDetail {
    const retryKey = input.requestId ? `${owner.id}:${input.requestId}` : null;
    const previous = retryKey ? this.byRequestKey.get(retryKey) : undefined;
    if (previous && this.clubs.has(previous)) return this.detail(owner, previous);
    if (this.memberOf.has(owner.id)) throw accountError(HttpStatus.CONFLICT, 'ALREADY_IN_CLUB', 'Leave your current club first');
    const name = input.name.trim().replace(/\s+/g, ' ');
    const tag = input.tag.trim().toUpperCase();
    const description = (input.description ?? '').trim();
    if (containsProfanity(name) || containsProfanity(tag) || containsProfanity(description)) {
      throw new BadRequestException('Club name, tag or description is not allowed');
    }
    if (this.byName.has(name.toLowerCase())) throw accountError(HttpStatus.CONFLICT, 'CLUB_NAME_TAKEN', 'Club name is taken');
    if (this.byTag.has(tag)) throw accountError(HttpStatus.CONFLICT, 'CLUB_TAG_TAKEN', 'Club tag is taken');
    const now = this.now();
    const c: Club = {
      id: randomUUID(),
      name,
      tag,
      description,
      icon: input.icon,
      visibility: input.visibility,
      ownerId: owner.id,
      createdAt: now,
      members: new Map([[owner.id, { role: 'OWNER', joinedAt: now, lastChatAt: null }]]),
      requests: new Map(),
    };
    this.clubs.set(c.id, c);
    this.byName.set(name.toLowerCase(), c.id);
    this.byTag.set(tag, c.id);
    this.memberOf.set(owner.id, c.id);
    if (retryKey) this.byRequestKey.set(retryKey, c.id);
    return this.detail(owner, c.id);
  }

  update(actor: User, clubId: string, patch: UpdateClubRequest): ClubDetail {
    const c = this.get(clubId);
    this.requireRank(c, actor.id, 'ADMIN');
    if (patch.description !== undefined) {
      const d = patch.description.trim();
      if (containsProfanity(d)) throw new BadRequestException('Club description is not allowed');
      c.description = d;
    }
    if (patch.icon) c.icon = patch.icon;
    if (patch.visibility) c.visibility = patch.visibility;
    return this.detail(actor, clubId);
  }

  join(user: User, clubId: string): JoinClubResponse {
    const c = this.get(clubId);
    if (c.members.has(user.id)) return { status: 'JOINED' };
    if (this.memberOf.has(user.id)) throw accountError(HttpStatus.CONFLICT, 'ALREADY_IN_CLUB', 'Leave your current club first');
    if (c.members.size >= CLUB_MAX_MEMBERS) throw accountError(HttpStatus.CONFLICT, 'CLUB_FULL', 'Club is full');
    if (c.visibility === 'PUBLIC') {
      this.addMember(c, user.id);
      return { status: 'JOINED' };
    }
    if (!c.requests.has(user.id)) {
      if (c.requests.size >= MAX_PENDING_REQUESTS) throw accountError(HttpStatus.CONFLICT, 'CLUB_FULL', 'Club is not taking more requests');
      c.requests.set(user.id, this.now());
      for (const [id, m] of c.members) {
        if (RANK[m.role] < RANK.ADMIN) continue;
        this.bus.notify(id, {
          type: 'CLUB_JOIN_REQUEST',
          category: 'CLUBS',
          title: c.name,
          body: `${user.username} asked to join`,
          data: { clubId: c.id, userId: user.id },
        });
      }
    }
    return { status: 'PENDING' };
  }

  cancelJoinRequest(user: User, clubId: string): void {
    this.get(clubId).requests.delete(user.id);
  }

  approve(actor: User, clubId: string, target: string): ClubDetail {
    const c = this.get(clubId);
    this.requireRank(c, actor.id, 'ADMIN');
    const id = this.directory.find(target)?.id ?? target;
    if (c.members.has(id)) return this.detail(actor, clubId);
    if (!c.requests.has(id)) throw accountError(HttpStatus.NOT_FOUND, 'REQUEST_NOT_FOUND', 'Join request not found');
    if (this.memberOf.has(id)) {
      c.requests.delete(id);
      throw accountError(HttpStatus.CONFLICT, 'ALREADY_IN_CLUB', 'That player joined another club');
    }
    if (c.members.size >= CLUB_MAX_MEMBERS) throw accountError(HttpStatus.CONFLICT, 'CLUB_FULL', 'Club is full');
    this.addMember(c, id);
    this.bus.notify(id, { type: 'CLUB_JOIN_APPROVED', category: 'CLUBS', title: c.name, body: `Welcome! You are now a member of ${c.name}`, data: { clubId: c.id } });
    return this.detail(actor, clubId);
  }

  /** Club name, for notifications. */
  nameOf(clubId: string): string {
    return this.get(clubId).name;
  }

  reject(actor: User, clubId: string, target: string): void {
    const c = this.get(clubId);
    this.requireRank(c, actor.id, 'ADMIN');
    const id = this.directory.find(target)?.id ?? target;
    if (!c.requests.delete(id)) throw accountError(HttpStatus.NOT_FOUND, 'REQUEST_NOT_FOUND', 'Join request not found');
  }

  leave(user: User, clubId: string): void {
    const c = this.get(clubId);
    if (!c.members.has(user.id)) throw accountError(HttpStatus.NOT_FOUND, 'NOT_A_MEMBER', 'You are not in this club');
    this.removeMember(c, user.id);
  }

  kick(actor: User, clubId: string, target: string): void {
    const c = this.get(clubId);
    const id = this.directory.find(target)?.id ?? target;
    const actorRole = this.requireRank(c, actor.id, 'ADMIN');
    const m = c.members.get(id);
    if (!m) throw accountError(HttpStatus.NOT_FOUND, 'NOT_A_MEMBER', 'Not a member of this club');
    if (RANK[actorRole] <= RANK[m.role]) throw insufficient();
    this.removeMember(c, id, 'KICKED');
  }

  /** OWNER only: removes the club and its chat. */
  deleteClub(actor: User, clubId: string): void {
    const c = this.get(clubId);
    this.requireRank(c, actor.id, 'OWNER');
    this.dissolve(c);
  }

  setRole(actor: User, clubId: string, target: string, role: ClubRole): ClubDetail {
    const c = this.get(clubId);
    const id = this.directory.find(target)?.id ?? target;
    const actorRole = this.requireRank(c, actor.id, 'ADMIN');
    const m = c.members.get(id);
    if (!m) throw accountError(HttpStatus.NOT_FOUND, 'NOT_A_MEMBER', 'Not a member of this club');
    if (id === actor.id) throw insufficient();
    if (role === 'OWNER') {
      if (actorRole !== 'OWNER') throw insufficient();
      c.members.get(actor.id)!.role = 'ADMIN';
      m.role = 'OWNER';
      c.ownerId = id;
      this.emit(c.id, 'OWNER_CHANGED', id, 'OWNER');
      return this.detail(actor, clubId);
    }
    if (RANK[actorRole] <= RANK[m.role] || RANK[actorRole] <= RANK[role]) throw insufficient();
    if (m.role !== role) {
      m.role = role;
      this.emit(c.id, 'ROLE_CHANGED', id, role);
    }
    return this.detail(actor, clubId);
  }

  // ------------------------------------------------ for club chat & stats --

  /** Role in the club, or `null`; 404 for an unknown club. */
  roleOf(clubId: string, userId: string): ClubRole | null {
    return this.get(clubId).members.get(userId)?.role ?? null;
  }

  memberIds(clubId: string): string[] {
    return [...this.get(clubId).members.keys()];
  }

  /** Actor (by rank) may act on target: `min` rank required, target strictly lower. */
  canActOn(clubId: string, actorId: string, targetId: string, min: ClubRole): boolean {
    const c = this.get(clubId);
    const a = c.members.get(actorId)?.role;
    const t = c.members.get(targetId)?.role;
    return !!a && RANK[a] >= RANK[min] && (!t || RANK[a] > RANK[t]);
  }

  noteChat(clubId: string, userId: string, at: number): void {
    const m = this.clubs.get(clubId)?.members.get(userId);
    if (m) m.lastChatAt = at;
  }

  members(clubId: string, sort: MemberSort, q?: string): ClubMemberDetail[] {
    const c = this.get(clubId);
    const since = this.now() - WEEK_MS;
    const needle = q?.trim().toLowerCase();
    const out: ClubMemberDetail[] = [];
    for (const [id, m] of c.members) {
      const u = this.users.findById(id);
      if (!u || (needle && !u.username.toLowerCase().includes(needle) && u.playerId !== needle.toUpperCase())) continue;
      const hands = this.stats.handsSince(id, since);
      const lastHand = this.stats.handsSince(id)[0]?.finishedAt ?? 0;
      out.push({
        ...this.directory.summary(u),
        role: m.role,
        joinedAt: m.joinedAt,
        lastActiveAt: Math.max(m.joinedAt, m.lastChatAt ?? 0, lastHand),
        weeklyScore: Math.max(0, hands.reduce((s, h) => s + h.delta, 0)),
        weeklyHands: hands.length,
      });
    }
    const byRole = (a: ClubMemberDetail, b: ClubMemberDetail) => RANK[b.role] - RANK[a.role];
    const byOnline = (a: ClubMemberDetail, b: ClubMemberDetail) => Number(b.online === true) - Number(a.online === true);
    const byActivity = (a: ClubMemberDetail, b: ClubMemberDetail) => b.lastActiveAt - a.lastActiveAt;
    const order = { role: [byRole, byOnline, byActivity], online: [byOnline, byRole, byActivity], activity: [byActivity, byRole, byOnline] }[sort];
    return out.sort((a, b) => order.reduce((r, f) => r || f(a, b), 0) || a.username.localeCompare(b.username));
  }

  clubStats(clubId: string): ClubStatsResponse {
    const c = this.get(clubId);
    const now = this.now();
    const weekStart = now - WEEK_MS;
    const today = Math.floor(now / DAY_MS) * DAY_MS;
    const trend = Array.from({ length: 7 }, (_, i) => ({ start: today - (6 - i) * DAY_MS, handsPlayed: 0, chipsWon: 0 }));
    const weekly: ClubStatsWindow = { handsPlayed: 0, chipsWon: 0, activeMembers: 0 };
    const allTime: ClubStatsWindow = { handsPlayed: 0, chipsWon: 0, activeMembers: 0 };
    let online = 0;
    let mostActive: { id: string; hands: number } | null = null;
    for (const id of c.members.keys()) {
      if (this.directory.visibleOnline(id)) online++;
      const hands = this.stats.handsSince(id);
      let weekHands = 0;
      for (const h of hands) {
        const won = Math.max(0, h.delta);
        allTime.handsPlayed++;
        allTime.chipsWon += won;
        if (h.finishedAt >= weekStart) {
          weekHands++;
          weekly.chipsWon += won;
        }
        const day = trend.find((d) => h.finishedAt >= d.start && h.finishedAt < d.start + DAY_MS);
        if (day) {
          day.handsPlayed++;
          day.chipsWon += won;
        }
      }
      weekly.handsPlayed += weekHands;
      if (hands.length) allTime.activeMembers++;
      if (weekHands) weekly.activeMembers++;
      if (weekHands && (!mostActive || weekHands > mostActive.hands) && this.privacy.showsInLeaderboards(id)) mostActive = { id, hands: weekHands };
    }
    const top: ClubLeaderboardEntry[] = this.leaderboard(clubId).entries.slice(0, 3);
    const mostActiveUser = mostActive ? this.users.findById(mostActive.id) : null;
    const globalRank = this.clubsLeaderboard(Number.MAX_SAFE_INTEGER).entries.find((e) => e.club.clubId === clubId)?.rank ?? 0;
    return {
      clubId,
      createdAt: c.createdAt,
      members: { total: c.members.size, online },
      weekly,
      allTime,
      topMembers: top,
      mostActiveMember: mostActive && mostActiveUser ? { player: this.directory.summary(mostActiveUser), handsPlayed: mostActive.hands } : null,
      level: clubLevel(weekly.handsPlayed * XP_PER_HAND),
      globalRank,
      trend: trend.map((d) => ({ day: new Date(d.start).toISOString().slice(0, 10), handsPlayed: d.handsPlayed, chipsWon: d.chipsWon })),
    };
  }

  // -------------------------------------------------------- leaderboards --

  leaderboard(clubId: string): ClubLeaderboardResponse {
    const c = this.get(clubId);
    const windowEnd = this.now();
    const windowStart = windowEnd - WEEK_MS;
    const rows = [];
    for (const [id, m] of c.members) {
      const u = this.users.findById(id);
      if (!u || !this.privacy.showsInLeaderboards(id)) continue;
      rows.push({ player: this.directory.summary(u), role: m.role, ...this.stats.weeklyScore(id, windowStart) });
    }
    rows.sort((a, b) => b.score - a.score || b.handsWon - a.handsWon || a.player.username.localeCompare(b.player.username));
    return { clubId, windowStart, windowEnd, entries: rows.map((r, i) => ({ rank: i + 1, ...r })) };
  }

  clubsLeaderboard(limit: number): ClubsLeaderboardResponse {
    const windowEnd = this.now();
    const windowStart = windowEnd - WEEK_MS;
    const rows = [...this.clubs.values()].map((c) => ({
      club: summary(c),
      score: [...c.members.keys()].reduce((s, id) => s + this.stats.weeklyScore(id, windowStart).score, 0),
    }));
    rows.sort((a, b) => b.score - a.score || b.club.memberCount - a.club.memberCount || a.club.name.localeCompare(b.club.name));
    return { windowStart, windowEnd, entries: rows.slice(0, limit).map((r, i) => ({ rank: i + 1, ...r })) };
  }

  // -------------------------------------------------------------- admin --

  /** Every club (admin list), biggest first. */
  adminList(q?: string): (ClubSummary & { ownerId: string })[] {
    const needle = q?.trim().toLowerCase();
    return [...this.clubs.values()]
      .filter((c) => !needle || c.name.toLowerCase().includes(needle) || c.tag.toLowerCase().includes(needle) || c.id === q)
      .sort((a, b) => b.members.size - a.members.size || a.name.localeCompare(b.name))
      .map((c) => ({ ...summary(c), ownerId: c.ownerId }));
  }

  adminDetail(clubId: string): ClubSummary & { ownerId: string; members: { userId: string; role: ClubRole; joinedAt: number; lastChatAt: number | null }[] } {
    const c = this.get(clubId);
    return {
      ...summary(c),
      ownerId: c.ownerId,
      members: [...c.members.entries()]
        .map(([userId, m]) => ({ userId, role: m.role, joinedAt: m.joinedAt, lastChatAt: m.lastChatAt }))
        .sort((a, b) => RANK[b.role] - RANK[a.role] || a.joinedAt - b.joinedAt),
    };
  }

  /** Staff removal of a club (and its chat): no role check. */
  adminDelete(clubId: string): void {
    this.dissolve(this.get(clubId));
  }

  /** Staff removal of a member (owner leaving hands the club on, as usual). */
  adminRemoveMember(clubId: string, userId: string): void {
    const c = this.get(clubId);
    if (!c.members.has(userId)) throw accountError(HttpStatus.NOT_FOUND, 'NOT_A_MEMBER', 'Not a member of this club');
    this.removeMember(c, userId, 'KICKED');
  }

  // ----------------------------------------------------------- internals --

  private get(clubId: string): Club {
    const c = this.clubs.get(clubId);
    if (!c) throw notFound();
    return c;
  }

  private requireRank(c: Club, userId: string, min: ClubRole): ClubRole {
    const role = c.members.get(userId)?.role;
    if (!role) throw accountError(HttpStatus.FORBIDDEN, 'NOT_A_MEMBER', 'You are not in this club');
    if (RANK[role] < RANK[min]) throw insufficient();
    return role;
  }

  private emit(clubId: string, type: ClubEvent['type'], userId: string, role: ClubRole | null): void {
    this.events.next({ clubId, type, userId, role });
  }

  private addMember(c: Club, userId: string): void {
    c.members.set(userId, { role: 'MEMBER', joinedAt: this.now(), lastChatAt: null });
    c.requests.delete(userId);
    this.memberOf.set(userId, c.id);
    // One club per player: their requests elsewhere are void.
    for (const other of this.clubs.values()) other.requests.delete(userId);
    this.emit(c.id, 'JOINED', userId, 'MEMBER');
  }

  private removeMember(c: Club, userId: string, how: 'LEFT' | 'KICKED' = 'LEFT'): void {
    c.members.delete(userId);
    this.memberOf.delete(userId);
    if (c.ownerId !== userId) return this.emit(c.id, how, userId, null);
    const successor = [...c.members.entries()].sort(([, a], [, b]) => RANK[b.role] - RANK[a.role] || a.joinedAt - b.joinedAt)[0];
    if (!successor) return this.dissolve(c);
    this.emit(c.id, how, userId, null);
    successor[1].role = 'OWNER';
    c.ownerId = successor[0];
    this.emit(c.id, 'OWNER_CHANGED', successor[0], 'OWNER');
  }

  private dissolve(c: Club): void {
    this.clubs.delete(c.id);
    this.byName.delete(c.name.toLowerCase());
    this.byTag.delete(c.tag);
    for (const id of c.members.keys()) this.memberOf.delete(id);
    for (const [k, v] of this.byRequestKey) if (v === c.id) this.byRequestKey.delete(k);
    this.emit(c.id, 'DISSOLVED', c.ownerId, null);
  }

  private forgetUser(userId: string): void {
    const id = this.memberOf.get(userId);
    const c = id ? this.clubs.get(id) : undefined;
    if (c) this.removeMember(c, userId);
    for (const other of this.clubs.values()) other.requests.delete(userId);
  }
}

function badge(c: Club): ClubBadge {
  return { clubId: c.id, name: c.name, tag: c.tag, icon: c.icon };
}

function summary(c: Club): ClubSummary {
  return {
    ...badge(c),
    description: c.description,
    visibility: c.visibility,
    memberCount: c.members.size,
    maxMembers: CLUB_MAX_MEMBERS,
    createdAt: c.createdAt,
  };
}
