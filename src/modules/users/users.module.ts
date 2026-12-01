import { Module } from '@nestjs/common';
import { AvatarsService } from './avatars.service.js';
import { SuspensionsService } from './suspensions.service.js';
import { UserActivityService } from './user-activity.service.js';
import { UsersRepository } from './users.repository.js';

@Module({
  providers: [UsersRepository, AvatarsService, SuspensionsService, UserActivityService],
  exports: [UsersRepository, AvatarsService, SuspensionsService, UserActivityService],
})
export class UsersModule {}
