import { Module } from '@nestjs/common';
import { NotificationBus } from './notification-bus.js';
import { UserNotifier } from './user-notifier.service.js';

/** Leaf module (no imports): any module can import it without creating cycles. */
@Module({
  providers: [UserNotifier, NotificationBus],
  exports: [UserNotifier, NotificationBus],
})
export class RealtimeModule {}
