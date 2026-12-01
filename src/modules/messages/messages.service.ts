import { HttpStatus, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { chatViolations } from '../../common/chat-violations.js';
import { randomUUID } from 'node:crypto';
import type { Subscription } from 'rxjs';
import { z } from 'zod';
import {
  AccountClientEvents,
  AccountServerEvents,
  DM_MAX_LENGTH,
  type ConversationsResponse,
  type ConversationView,
  type DirectMessageView,
  type DmDeletedEventPayload,
  type DmMessageEventPayload,
  type DmReadEventPayload,
  type DmTypingEventPayload,
  type MessageHistoryResponse,
  type ReportMessageRequest,
  type ReportReceipt,
} from '../../contracts/accounts.contracts.js';
import { accountError } from '../../common/account-errors.js';
import { moderateText } from '../../common/text-moderation.js';
import { NotificationBus } from '../realtime/notification-bus.js';
import { UserNotifier } from '../realtime/user-notifier.service.js';
import { PlayerDirectory } from '../social/player-directory.service.js';
import { PrivacyService } from '../social/privacy.service.js';
import { ReportsService } from '../social/reports.service.js';
import { ChatRateLimiter } from '../tables/chat-moderation.js';
import { UsersRepository, type User } from '../users/users.repository.js';

export const DM_PER_MINUTE = 20;
export const DM_KEEP_PER_CONVERSATION = 1_000;
const TYPING_INTERVAL_MS = 2_000;

interface Message {
  id: string;
  seq: number;
  fromId: string;
  toId: string;
  text: string;
  deleted: boolean;
  clientMessageId: string;
  createdAt: number;
}

interface Conversation {
  key: string;
  a: string;
  b: string;
  messages: Message[];
  nextSeq: number;
  /** userId -> highest seq they have read */
  readUpTo: Map<string, number>;
  updatedAt: number;
}

const typingSchema = z.strictObject({ toUserId: z.string().min(1).max(64) });

/**
 * One-to-one direct messages. Blocked either way -> 403 BLOCKED; the
 * recipient's `allowMessages` privacy setting -> 403 NOT_ALLOWED. Texts go
 * through the table-chat filter; 20 messages a minute per sender; a retried
 * send with the same `clientMessageId` returns the original message.
 */
@Injectable()
export class MessagesService implements OnModuleInit, OnModuleDestroy {
  private readonly conversations = new Map<string, Conversation>();
  private readonly byClientId = new Map<string, { key: string; id: string }>();
  private readonly limiter = new ChatRateLimiter(DM_PER_MINUTE, 60_000);
  private readonly typingAt = new Map<string, number>();
  private sub?: Subscription;
  now: () => number = Date.now;

  constructor(
    private readonly users: UsersRepository,
    private readonly directory: PlayerDirectory,
    private readonly privacy: PrivacyService,
    private readonly reports: ReportsService,
    private readonly notifier: UserNotifier,
    private readonly bus: NotificationBus,
  ) {}

  onModuleInit(): void {
    this.sub = this.users.deletions.subscribe((id) => this.forgetUser(id));
    this.notifier.handle(AccountClientEvents.DmTyping, (userId, payload) => this.typing(userId, payload));
  }

  onModuleDestroy(): void {
    this.sub?.unsubscribe();
  }

  send(sender: User, target: string, clientMessageId: string, rawText: string): DirectMessageView {
    const retryKey = `${sender.id}:${clientMessageId}`;
    const prior = this.byClientId.get(retryKey);
    const priorMsg = prior && this.conversations.get(prior.key)?.messages.find((m) => m.id === prior.id);
    if (priorMsg) return view(priorMsg);

    const to = this.directory.require(target, sender.id);
    this.assertCanMessage(sender.id, to.id);
    const text = moderateText(rawText, DM_MAX_LENGTH);
    chatViolations.note('DM', sender.id, to.id, rawText, text, this.now());
    if (!text) throw accountError(HttpStatus.BAD_REQUEST, 'NOT_ALLOWED', 'Message is empty');
    if (!this.limiter.allow(sender.id, this.now())) throw accountError(HttpStatus.TOO_MANY_REQUESTS, 'RATE_LIMITED', 'You are sending messages too fast');

    const c = this.conversation(sender.id, to.id, true)!;
    const m: Message = { id: randomUUID(), seq: c.nextSeq++, fromId: sender.id, toId: to.id, text, deleted: false, clientMessageId, createdAt: this.now() };
    c.messages.push(m);
    c.updatedAt = m.createdAt;
    c.readUpTo.set(sender.id, m.seq); // your own messages are read
    this.byClientId.set(retryKey, { key: c.key, id: m.id });
    if (c.messages.length > DM_KEEP_PER_CONVERSATION) {
      const dropped = c.messages.shift()!;
      this.byClientId.delete(`${dropped.fromId}:${dropped.clientMessageId}`);
    }
    const payload: DmMessageEventPayload = { message: view(m) };
    this.notifier.emit(to.id, AccountServerEvents.DmMessage, payload);
    this.notifier.emit(sender.id, AccountServerEvents.DmMessage, payload); // sender's other devices
    // Push only when they're away; the conversation list is the inbox.
    this.bus.notify(to.id, {
      type: 'DM_RECEIVED',
      category: 'MESSAGES',
      title: sender.username,
      body: text.length > 120 ? `${text.slice(0, 117)}...` : text,
      data: { userId: sender.id, messageId: m.id },
      inbox: false,
      pushOnlyWhenOffline: true,
    });
    return view(m);
  }

  history(user: User, target: string, before: number | undefined, limit: number): MessageHistoryResponse {
    const other = this.directory.require(target, user.id);
    const c = this.conversation(user.id, other.id, false);
    const older = (c?.messages ?? []).filter((m) => before === undefined || m.seq < before);
    const page = older.slice(-limit);
    return {
      player: this.directory.summary(other),
      messages: page.map(view),
      nextBefore: older.length > page.length ? page[0].seq : null,
      theirReadUpTo: c?.readUpTo.get(other.id) ?? 0,
    };
  }

  markRead(user: User, target: string, upTo: number): { upTo: number; unreadTotal: number } {
    const other = this.directory.require(target, user.id);
    const c = this.conversation(user.id, other.id, false);
    if (!c) return { upTo: 0, unreadTotal: this.unreadTotal(user.id) };
    const capped = Math.min(upTo, c.nextSeq - 1);
    const current = c.readUpTo.get(user.id) ?? 0;
    if (capped > current) {
      c.readUpTo.set(user.id, capped);
      this.notifier.emit<DmReadEventPayload>(other.id, AccountServerEvents.DmRead, { userId: user.id, upTo: capped });
    }
    return { upTo: Math.max(capped, current), unreadTotal: this.unreadTotal(user.id) };
  }

  /** Soft delete of your own message: text removed, slot kept. Idempotent. */
  delete(user: User, target: string, messageId: string): void {
    const other = this.directory.find(target)?.id ?? target;
    const c = this.conversation(user.id, other, false);
    const m = c?.messages.find((x) => x.id === messageId);
    if (!c || !m || m.fromId !== user.id) throw accountError(HttpStatus.NOT_FOUND, 'MESSAGE_NOT_FOUND', 'Message not found');
    if (m.deleted) return;
    m.deleted = true;
    m.text = '';
    this.notifier.emit<DmDeletedEventPayload>(m.toId, AccountServerEvents.DmDeleted, { messageId: m.id, seq: m.seq, userId: user.id });
    this.notifier.emit<DmDeletedEventPayload>(user.id, AccountServerEvents.DmDeleted, { messageId: m.id, seq: m.seq, userId: m.toId });
  }

  /** Reports a message you received; the text is attached to the report. */
  report(user: User, target: string, messageId: string, input: ReportMessageRequest): ReportReceipt {
    const other = this.directory.require(target, user.id);
    const m = this.conversation(user.id, other.id, false)?.messages.find((x) => x.id === messageId);
    if (!m || m.fromId !== other.id || m.deleted) throw accountError(HttpStatus.NOT_FOUND, 'MESSAGE_NOT_FOUND', 'Message not found');
    return this.reports.create(user, { targetUserId: other.id, reason: input.reason, details: input.details }, { messageId: m.id, messageText: m.text });
  }

  list(user: User): ConversationsResponse {
    const out: ConversationView[] = [];
    for (const c of this.conversations.values()) {
      if (c.a !== user.id && c.b !== user.id) continue;
      const otherId = c.a === user.id ? c.b : c.a;
      const other = this.users.findById(otherId);
      if (!other) continue;
      out.push({
        player: this.directory.summary(other),
        lastMessage: c.messages.length ? view(c.messages[c.messages.length - 1]) : null,
        unread: this.unreadIn(c, user.id),
        theirReadUpTo: c.readUpTo.get(otherId) ?? 0,
        updatedAt: c.updatedAt,
      });
    }
    out.sort((x, y) => y.updatedAt - x.updatedAt);
    return { conversations: out, unreadTotal: out.reduce((s, c) => s + c.unread, 0) };
  }

  unreadTotal(userId: string): number {
    let n = 0;
    for (const c of this.conversations.values()) if (c.a === userId || c.b === userId) n += this.unreadIn(c, userId);
    return n;
  }

  // ----------------------------------------------------------- internals --

  private assertCanMessage(from: string, to: string): void {
    if (this.privacy.isBlocked(from, to)) throw accountError(HttpStatus.FORBIDDEN, 'BLOCKED', 'You cannot message this player');
    if (!this.privacy.canMessage(from, to)) throw accountError(HttpStatus.FORBIDDEN, 'NOT_ALLOWED', 'This player is not accepting messages from you');
  }

  private typing(userId: string, payload: unknown): { ok: boolean; error?: string } {
    const p = typingSchema.safeParse(payload);
    if (!p.success) return { ok: false, error: 'INVALID_PAYLOAD' };
    const to = this.directory.find(p.data.toUserId);
    if (!to || !this.users.findById(userId) || to.id === userId) return { ok: false, error: 'PLAYER_NOT_FOUND' };
    if (this.privacy.isBlocked(userId, to.id) || !this.privacy.canMessage(userId, to.id)) return { ok: false, error: 'NOT_ALLOWED' };
    const key = `${userId}>${to.id}`;
    const now = this.now();
    if (now - (this.typingAt.get(key) ?? 0) < TYPING_INTERVAL_MS) return { ok: true }; // throttled, silently
    this.typingAt.set(key, now);
    if (this.typingAt.size > 10_000) this.typingAt.clear();
    this.notifier.emit<DmTypingEventPayload>(to.id, AccountServerEvents.DmTyping, { userId });
    return { ok: true };
  }

  private unreadIn(c: Conversation, userId: string): number {
    const read = c.readUpTo.get(userId) ?? 0;
    return c.messages.filter((m) => m.toId === userId && m.seq > read && !m.deleted).length;
  }

  private conversation(x: string, y: string, create: boolean): Conversation | undefined {
    const [a, b] = x < y ? [x, y] : [y, x];
    const key = `${a}|${b}`;
    let c = this.conversations.get(key);
    if (!c && create) this.conversations.set(key, (c = { key, a, b, messages: [], nextSeq: 1, readUpTo: new Map(), updatedAt: this.now() }));
    return c;
  }

  /** Conversations of a deleted account go with it (both sides). */
  private forgetUser(userId: string): void {
    for (const [key, c] of this.conversations) {
      if (c.a !== userId && c.b !== userId) continue;
      for (const m of c.messages) this.byClientId.delete(`${m.fromId}:${m.clientMessageId}`);
      this.conversations.delete(key);
    }
  }
}

function view(m: Message): DirectMessageView {
  return {
    messageId: m.id,
    seq: m.seq,
    fromUserId: m.fromId,
    toUserId: m.toId,
    text: m.text,
    deleted: m.deleted,
    clientMessageId: m.clientMessageId,
    createdAt: m.createdAt,
  };
}
