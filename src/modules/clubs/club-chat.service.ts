import { HttpStatus, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { chatViolations } from '../../common/chat-violations.js';
import { randomUUID } from 'node:crypto';
import type { Subscription } from 'rxjs';
import {
  AccountServerEvents,
  CLUB_CHAT_MAX_LENGTH,
  type ClubChatHistoryResponse,
  type ClubChatMessageView,
  type ClubMessageDeletedEventPayload,
  type ClubMessageEventPayload,
  type ClubPinnedEventPayload,
  type ClubRole,
  type ClubSystemEvent,
} from '../../contracts/accounts.contracts.js';
import { accountError } from '../../common/account-errors.js';
import { moderateText } from '../../common/text-moderation.js';
import { NotificationBus } from '../realtime/notification-bus.js';
import { UserNotifier } from '../realtime/user-notifier.service.js';
import { ChatRateLimiter } from '../tables/chat-moderation.js';
import { UsersRepository, type User } from '../users/users.repository.js';
import { ClubsService, type ClubEvent } from './clubs.service.js';

export const CLUB_CHAT_PER_MINUTE = 20;
export const CLUB_CHAT_KEEP = 500;
export const MAX_MUTE_MINUTES = 7 * 24 * 60;

interface ChatMessage {
  id: string;
  seq: number;
  kind: 'TEXT' | 'SYSTEM';
  fromId: string | null;
  text: string;
  system: { event: ClubSystemEvent; userId: string; role: ClubRole | null } | null;
  deleted: boolean;
  clientMessageId: string | null;
  createdAt: number;
}

interface Channel {
  clubId: string;
  messages: ChatMessage[];
  nextSeq: number;
  pinnedId: string | null;
  /** userId -> muted until (epoch ms) */
  mutes: Map<string, number>;
}

const notMember = () => accountError(HttpStatus.FORBIDDEN, 'NOT_A_MEMBER', 'You are not in this club');
const insufficient = () => accountError(HttpStatus.FORBIDDEN, 'INSUFFICIENT_ROLE', 'Your club role does not allow that');
const notFound = () => accountError(HttpStatus.NOT_FOUND, 'MESSAGE_NOT_FOUND', 'Message not found');

/**
 * Members-only club chat: same filter and rate limit as direct messages,
 * system lines for joins/leaves/kicks/role changes, a pinned announcement
 * (ADMIN+), and moderation (MODERATOR+: delete messages, mute lower roles).
 */
@Injectable()
export class ClubChatService implements OnModuleInit, OnModuleDestroy {
  private readonly channels = new Map<string, Channel>();
  private readonly byClientId = new Map<string, string>();
  private readonly limiter = new ChatRateLimiter(CLUB_CHAT_PER_MINUTE, 60_000);
  private sub?: Subscription;
  now: () => number = Date.now;

  constructor(
    private readonly clubs: ClubsService,
    private readonly users: UsersRepository,
    private readonly notifier: UserNotifier,
    private readonly bus: NotificationBus,
  ) {}

  onModuleInit(): void {
    this.sub = this.clubs.events.subscribe((e) => this.onClubEvent(e));
  }

  onModuleDestroy(): void {
    this.sub?.unsubscribe();
  }

  history(user: User, clubId: string, before: number | undefined, limit: number): ClubChatHistoryResponse {
    if (!this.clubs.roleOf(clubId, user.id)) throw notMember();
    const ch = this.channel(clubId);
    const older = ch.messages.filter((m) => before === undefined || m.seq < before);
    const page = older.slice(-limit);
    const pinned = ch.pinnedId ? ch.messages.find((m) => m.id === ch.pinnedId && !m.deleted) : undefined;
    return {
      messages: page.map((m) => this.view(clubId, m)),
      nextBefore: older.length > page.length ? page[0].seq : null,
      pinned: pinned ? this.view(clubId, pinned) : null,
      mutedUntil: this.mutedUntil(ch, user.id),
    };
  }

  post(user: User, clubId: string, clientMessageId: string, rawText: string): ClubChatMessageView {
    if (!this.clubs.roleOf(clubId, user.id)) throw notMember();
    const ch = this.channel(clubId);
    const retryKey = `${clubId}:${user.id}:${clientMessageId}`;
    const priorId = this.byClientId.get(retryKey);
    const prior = priorId ? ch.messages.find((m) => m.id === priorId) : undefined;
    if (prior) return this.view(clubId, prior);
    const until = this.mutedUntil(ch, user.id);
    if (until) throw accountError(HttpStatus.FORBIDDEN, 'MUTED', 'You are muted in this club', { mutedUntil: until });
    const text = moderateText(rawText, CLUB_CHAT_MAX_LENGTH);
    chatViolations.note('CLUB', user.id, clubId, rawText, text, this.now());
    if (!text) throw accountError(HttpStatus.BAD_REQUEST, 'NOT_ALLOWED', 'Message is empty');
    if (!this.limiter.allow(user.id, this.now())) throw accountError(HttpStatus.TOO_MANY_REQUESTS, 'RATE_LIMITED', 'You are sending messages too fast');
    const m = this.append(ch, { kind: 'TEXT', fromId: user.id, text, system: null, clientMessageId });
    this.byClientId.set(retryKey, m.id);
    this.clubs.noteChat(clubId, user.id, m.createdAt);
    this.notifyMentions(user, clubId, m);
    return this.view(clubId, m);
  }

  /** Authors delete their own; MODERATOR+ delete anyone's of a lower role (or a former member's). */
  deleteMessage(user: User, clubId: string, messageId: string): void {
    const role = this.clubs.roleOf(clubId, user.id);
    if (!role) throw notMember();
    const ch = this.channel(clubId);
    const m = ch.messages.find((x) => x.id === messageId);
    if (!m || m.kind !== 'TEXT') throw notFound();
    if (m.deleted) return;
    if (m.fromId !== user.id && !this.clubs.canActOn(clubId, user.id, m.fromId!, 'MODERATOR')) throw insufficient();
    m.deleted = true;
    m.text = '';
    if (ch.pinnedId === m.id) this.setPinned(ch, null);
    this.broadcast<ClubMessageDeletedEventPayload>(clubId, AccountServerEvents.ClubMessageDeleted, { clubId, messageId: m.id, seq: m.seq });
  }

  /** Staff view: latest messages (deleted ones blanked) and the pin. */
  adminRecent(clubId: string, limit = 50): { pinnedId: string | null; messages: { id: string; seq: number; kind: 'TEXT' | 'SYSTEM'; fromId: string | null; text: string; deleted: boolean; createdAt: number }[] } {
    const ch = this.channel(clubId);
    return {
      pinnedId: ch.pinnedId,
      messages: ch.messages.slice(-limit).map((m) => ({ id: m.id, seq: m.seq, kind: m.kind, fromId: m.fromId, text: m.kind === 'SYSTEM' ? this.view(clubId, m).text : m.text, deleted: m.deleted, createdAt: m.createdAt })),
    };
  }

  /** Staff delete of any text message. Returns false when it was already deleted. */
  adminDeleteMessage(clubId: string, messageId: string): boolean {
    const ch = this.channel(clubId);
    const m = ch.messages.find((x) => x.id === messageId);
    if (!m || m.kind !== 'TEXT') throw notFound();
    if (m.deleted) return false;
    m.deleted = true;
    m.text = '';
    if (ch.pinnedId === m.id) this.setPinned(ch, null);
    this.broadcast<ClubMessageDeletedEventPayload>(clubId, AccountServerEvents.ClubMessageDeleted, { clubId, messageId: m.id, seq: m.seq });
    return true;
  }

  /** Staff unpin. Returns the id that was pinned. */
  adminClearPin(clubId: string): string | null {
    const ch = this.channel(clubId);
    const was = ch.pinnedId;
    if (was) this.setPinned(ch, null);
    return was;
  }

  /** ADMIN+: pin a text message as the announcement, or `null` to unpin. */
  pin(user: User, clubId: string, messageId: string | null): ClubChatMessageView | null {
    const role = this.clubs.roleOf(clubId, user.id);
    if (!role) throw notMember();
    if (role !== 'OWNER' && role !== 'ADMIN') throw insufficient();
    const ch = this.channel(clubId);
    if (messageId === null) {
      this.setPinned(ch, null);
      return null;
    }
    const m = ch.messages.find((x) => x.id === messageId && x.kind === 'TEXT' && !x.deleted);
    if (!m) throw notFound();
    this.setPinned(ch, m);
    return this.view(clubId, m);
  }

  /** MODERATOR+, lower roles only. Returns the end of the mute. */
  mute(user: User, clubId: string, targetId: string, minutes: number): { mutedUntil: number } {
    const target = this.resolveMember(clubId, targetId);
    if (!this.clubs.roleOf(clubId, user.id)) throw notMember();
    if (!this.clubs.canActOn(clubId, user.id, target, 'MODERATOR')) throw insufficient();
    const until = this.now() + Math.min(Math.max(1, Math.floor(minutes)), MAX_MUTE_MINUTES) * 60_000;
    this.channel(clubId).mutes.set(target, until);
    return { mutedUntil: until };
  }

  unmute(user: User, clubId: string, targetId: string): void {
    const target = this.resolveMember(clubId, targetId);
    if (!this.clubs.roleOf(clubId, user.id)) throw notMember();
    if (!this.clubs.canActOn(clubId, user.id, target, 'MODERATOR')) throw insufficient();
    this.channel(clubId).mutes.delete(target);
  }

  // ----------------------------------------------------------- internals --

  /** `@username` of a member (not yourself), at most 5 per message. */
  private notifyMentions(author: User, clubId: string, m: ChatMessage): void {
    const names = new Set([...m.text.matchAll(/@([A-Za-z0-9_]{3,24})/g)].map((x) => x[1].toLowerCase()));
    if (!names.size) return;
    const clubName = this.clubs.nameOf(clubId);
    let sent = 0;
    for (const id of this.clubs.memberIds(clubId)) {
      const u = this.users.findById(id);
      if (!u || u.id === author.id || !names.has(u.username.toLowerCase()) || sent++ >= 5) continue;
      this.bus.notify(u.id, {
        type: 'CLUB_MENTION',
        category: 'CLUBS',
        title: `${author.username} in ${clubName}`,
        body: m.text.length > 120 ? `${m.text.slice(0, 117)}...` : m.text,
        data: { clubId, messageId: m.id },
      });
    }
  }

  private resolveMember(clubId: string, idOrPlayerId: string): string {
    const u = this.users.findById(idOrPlayerId) ?? this.users.findByPlayerId(idOrPlayerId);
    const id = u?.id ?? idOrPlayerId;
    if (!this.clubs.roleOf(clubId, id)) throw accountError(HttpStatus.NOT_FOUND, 'NOT_A_MEMBER', 'Not a member of this club');
    return id;
  }

  private mutedUntil(ch: Channel, userId: string): number | null {
    const until = ch.mutes.get(userId);
    if (!until) return null;
    if (until <= this.now()) {
      ch.mutes.delete(userId);
      return null;
    }
    return until;
  }

  private setPinned(ch: Channel, m: ChatMessage | null): void {
    ch.pinnedId = m?.id ?? null;
    this.broadcast<ClubPinnedEventPayload>(ch.clubId, AccountServerEvents.ClubPinned, { clubId: ch.clubId, message: m ? this.view(ch.clubId, m) : null });
  }

  private onClubEvent(e: ClubEvent): void {
    if (e.type === 'DISSOLVED') {
      const ch = this.channels.get(e.clubId);
      if (ch) for (const m of ch.messages) if (m.fromId && m.clientMessageId) this.byClientId.delete(`${e.clubId}:${m.fromId}:${m.clientMessageId}`);
      this.channels.delete(e.clubId);
      return;
    }
    const name = this.users.findById(e.userId)?.username ?? 'A player';
    const text = {
      JOINED: `${name} joined the club`,
      LEFT: `${name} left the club`,
      KICKED: `${name} was removed from the club`,
      ROLE_CHANGED: `${name} is now ${e.role?.toLowerCase() ?? 'a member'}`,
      OWNER_CHANGED: `${name} is the new owner`,
    }[e.type];
    if (e.type === 'LEFT' || e.type === 'KICKED') this.channels.get(e.clubId)?.mutes.delete(e.userId);
    this.append(this.channel(e.clubId), { kind: 'SYSTEM', fromId: null, text, system: { event: e.type, userId: e.userId, role: e.role }, clientMessageId: null });
  }

  private append(ch: Channel, m: Omit<ChatMessage, 'id' | 'seq' | 'deleted' | 'createdAt'>): ChatMessage {
    const msg: ChatMessage = { ...m, id: randomUUID(), seq: ch.nextSeq++, deleted: false, createdAt: this.now() };
    ch.messages.push(msg);
    if (ch.messages.length > CLUB_CHAT_KEEP) {
      const dropped = ch.messages.shift()!;
      if (dropped.fromId && dropped.clientMessageId) this.byClientId.delete(`${ch.clubId}:${dropped.fromId}:${dropped.clientMessageId}`);
      if (ch.pinnedId === dropped.id) ch.pinnedId = null;
    }
    this.broadcast<ClubMessageEventPayload>(ch.clubId, AccountServerEvents.ClubMessage, { message: this.view(ch.clubId, msg) });
    return msg;
  }

  private broadcast<T>(clubId: string, type: (typeof AccountServerEvents)[keyof typeof AccountServerEvents], payload: T): void {
    let ids: string[];
    try {
      ids = this.clubs.memberIds(clubId);
    } catch {
      return; // club gone
    }
    for (const id of ids) if (this.notifier.isOnline(id)) this.notifier.emit(id, type, payload);
  }

  private channel(clubId: string): Channel {
    let ch = this.channels.get(clubId);
    if (!ch) this.channels.set(clubId, (ch = { clubId, messages: [], nextSeq: 1, pinnedId: null, mutes: new Map() }));
    return ch;
  }

  private view(clubId: string, m: ChatMessage): ClubChatMessageView {
    let from: ClubChatMessageView['from'] = null;
    if (m.fromId) {
      const u = this.users.findById(m.fromId);
      from = {
        userId: m.fromId,
        username: u?.username ?? 'Former member',
        avatar: u?.avatar ?? 'ace',
        role: this.clubs.roleOf(clubId, m.fromId) ?? 'MEMBER',
      };
    }
    return {
      messageId: m.id,
      seq: m.seq,
      clubId,
      kind: m.kind,
      from,
      text: m.text,
      system: m.system,
      deleted: m.deleted,
      clientMessageId: m.clientMessageId,
      createdAt: m.createdAt,
    };
  }
}
