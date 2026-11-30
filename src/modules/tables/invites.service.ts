import { BadRequestException, HttpException, Injectable, Optional, type OnModuleDestroy } from '@nestjs/common';
import { NotificationBus } from '../realtime/notification-bus.js';
import { PrivacyService } from '../social/privacy.service.js';
import { randomUUID } from 'node:crypto';
import {
  ServerEvents,
  type InviteResultPayload,
  type InviteStatus,
  type InviteView,
  type ServerEventName,
} from '../../contracts/game.contracts.js';
import type { User } from '../users/users.repository.js';
import { PresenceService } from './presence.service.js';
import { TablesService } from './tables.service.js';

export const INVITE_TTL_MS = 60_000;
const MAX_PENDING_PER_SENDER = 5;

export class InviteError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

interface PendingInvite {
  view: InviteView;
  requestKey: string;
  timer: NodeJS.Timeout;
}

/**
 * Player-to-player "let's play" requests. An invite points at a concrete
 * table (the sender's table, or a private table created for them); on accept
 * both players are told to join it. Delivery is via `notify`, wired by the
 * gateway to the `user:<id>` rooms.
 */
@Injectable()
export class InvitesService implements OnModuleDestroy {
  private readonly pending = new Map<string, PendingInvite>();
  private readonly byRequest = new Map<string, string>();
  notify: (userId: string, type: ServerEventName, payload: unknown) => void = () => undefined;

  constructor(
    private readonly presence: PresenceService,
    private readonly tables: TablesService,
    @Optional() private readonly privacy?: PrivacyService,
    @Optional() private readonly bus?: NotificationBus,
  ) {}

  onModuleDestroy(): void {
    for (const p of this.pending.values()) clearTimeout(p.timer);
  }

  send(from: User, toUserId: string, requestId: string, tableId?: string): InviteView {
    const requestKey = `${from.id}:${requestId}`;
    const existingId = this.byRequest.get(requestKey);
    if (existingId && this.pending.has(existingId)) return this.pending.get(existingId)!.view; // retried send

    if (toUserId === from.id) throw new InviteError('CANNOT_INVITE_SELF');
    if (toUserId.startsWith('bot:')) throw new InviteError('CANNOT_INVITE_BOT');
    // Blocks and the invitee's "who can invite me" setting (accounts/social).
    if (this.privacy && !this.privacy.canInvite(from.id, toUserId)) throw new InviteError('INVITES_NOT_ALLOWED');
    if (!this.presence.isOnline(toUserId)) throw new InviteError('PLAYER_OFFLINE');
    const mine = [...this.pending.values()].filter((p) => p.view.from.userId === from.id);
    const samePair = mine.find((p) => p.view.toUserId === toUserId);
    if (samePair) return samePair.view;
    if (mine.length >= MAX_PENDING_PER_SENDER) throw new InviteError('TOO_MANY_PENDING_INVITES');

    let table;
    try {
      table = this.tables.tableForInvite(from, tableId);
    } catch (e) {
      throw new InviteError(e instanceof HttpException ? String(e.message) : 'TABLE_UNAVAILABLE');
    }
    if (table.seatOf(toUserId) !== null) throw new InviteError('ALREADY_AT_TABLE');

    const now = Date.now();
    const view: InviteView = {
      inviteId: randomUUID(),
      from: { userId: from.id, username: from.username, avatar: from.avatar, level: from.level },
      toUserId,
      table: table.summary(),
      createdAt: now,
      expiresAt: now + INVITE_TTL_MS,
    };
    const timer = setTimeout(() => this.finish(view.inviteId, 'EXPIRED'), INVITE_TTL_MS);
    timer.unref();
    this.pending.set(view.inviteId, { view, requestKey, timer });
    this.byRequest.set(requestKey, view.inviteId);
    this.notify(toUserId, ServerEvents.InviteReceived, { invite: view });
    this.bus?.notify(toUserId, {
      type: 'INVITE_RECEIVED',
      category: 'INVITES',
      title: from.username,
      body: 'invited you to play',
      data: { inviteId: view.inviteId, tableId: view.table.tableId },
    });
    return view;
  }

  respond(user: User, inviteId: string, accept: boolean): InviteResultPayload {
    const p = this.pending.get(inviteId);
    if (!p || p.view.toUserId !== user.id) throw new InviteError('INVITE_NOT_FOUND');
    if (!accept) return this.finish(inviteId, 'DECLINED')!;
    const table = this.tables.find(p.view.table.tableId);
    if (!table || (table.seatedCount() >= table.config.maxSeats && table.seatOf(user.id) === null)) {
      this.finish(inviteId, 'CANCELLED');
      throw new InviteError('TABLE_FULL');
    }
    // Accepting an invite lets the player in without the table PIN.
    this.tables.grantAccess(table.id, user.id);
    return this.finish(inviteId, 'ACCEPTED')!;
  }

  cancel(user: User, inviteId: string): void {
    const p = this.pending.get(inviteId);
    if (!p || p.view.from.userId !== user.id) throw new InviteError('INVITE_NOT_FOUND');
    this.finish(inviteId, 'CANCELLED');
  }

  /** Account deleted: cancel everything they sent or received. */
  forgetUser(userId: string): void {
    for (const p of this.pending.values()) {
      if (p.view.from.userId === userId || p.view.toUserId === userId) this.finish(p.view.inviteId, 'CANCELLED');
    }
  }

  /** Invites waiting for this user (re-sent when they reconnect). */
  pendingFor(userId: string): InviteView[] {
    return [...this.pending.values()].filter((p) => p.view.toUserId === userId).map((p) => p.view);
  }

  /** Invites this user sent that are still open. */
  sentBy(userId: string): InviteView[] {
    return [...this.pending.values()].filter((p) => p.view.from.userId === userId).map((p) => p.view);
  }

  private finish(inviteId: string, status: InviteStatus): InviteResultPayload | null {
    const p = this.pending.get(inviteId);
    if (!p) return null;
    clearTimeout(p.timer);
    this.pending.delete(inviteId);
    this.byRequest.delete(p.requestKey);
    const result: InviteResultPayload = {
      inviteId,
      status,
      tableId: p.view.table.tableId,
      fromUserId: p.view.from.userId,
      toUserId: p.view.toUserId,
    };
    this.notify(result.fromUserId, ServerEvents.InviteResult, result);
    this.notify(result.toUserId, ServerEvents.InviteResult, result);
    return result;
  }
}

export function inviteErrorCode(e: unknown): string {
  if (e instanceof InviteError) return e.code;
  if (e instanceof BadRequestException) return String(e.message);
  return 'INVITE_FAILED';
}
