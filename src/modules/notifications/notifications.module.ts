import { Module } from '@nestjs/common';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { UsersModule } from '../users/users.module.js';
import { createPushSender } from './fcm.js';
import { NotificationsController } from './notifications.controller.js';
import { NotificationsService, PUSH_SENDER } from './notifications.service.js';

/**
 * Inbox, devices, preferences and FCM push. Other modules don't import it:
 * they call `NotificationBus.notify()` (RealtimeModule), which this module consumes.
 */
@Module({
  imports: [UsersModule, RealtimeModule],
  controllers: [NotificationsController],
  providers: [NotificationsService, { provide: PUSH_SENDER, useFactory: () => createPushSender() }],
  exports: [NotificationsService],
})
export class NotificationsModule {}
