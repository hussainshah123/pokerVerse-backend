import { Module } from '@nestjs/common';
import { AvatarsService } from './avatars.service.js';
import { SuspensionsService } from './suspensions.service.js';
import { UsersRepository } from './users.repository.js';

@Module({
  providers: [UsersRepository, AvatarsService, SuspensionsService],
  exports: [UsersRepository, AvatarsService, SuspensionsService],
})
export class UsersModule {}
