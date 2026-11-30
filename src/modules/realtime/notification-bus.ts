import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { Subject } from 'rxjs';
import type { NotificationCategory } from '../../contracts/accounts.contracts.js';

export interface NotifyInput {
  /** e.g. INVITE_RECEIVED, PURCHASE_GRANTED, TOURNAMENT_STARTING */
  type: string;
  category: NotificationCategory;
  title: string;
  body: string;
  data?: Record<string, string>;
  /** Keep it in the in-app inbox (default true). DMs use false: the conversation list is their inbox. */
  inbox?: boolean;
  /** Only push when the user has no open socket. Default: true, except TOURNAMENTS (pushed even while online). */
  pushOnlyWhenOffline?: boolean;
}

export interface NotifyRequest {
  userId: string;
  input: NotifyInput;
}

/**
 * The one way to notify a player from any module, without importing the
 * notifications module (which would create import cycles):
 *
 * ```ts
 * constructor(private readonly bus: NotificationBus) {} // import RealtimeModule
 * this.bus.notify(userId, { type: 'PURCHASE_GRANTED', category: 'PURCHASES', title: 'Chips added', body: '15,000 chips are in your wallet' });
 * ```
 *
 * NotificationsService stores it (inbox), pushes `notification:new` to open
 * sockets, and sends an FCM push per the player's preferences and quiet hours.
 */
@Injectable()
export class NotificationBus implements OnModuleDestroy {
  readonly requests = new Subject<NotifyRequest>();

  notify(userId: string, input: NotifyInput): void {
    this.requests.next({ userId, input });
  }

  onModuleDestroy(): void {
    this.requests.complete();
  }
}
