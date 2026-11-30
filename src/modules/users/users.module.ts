import { Module } from '@nestjs/common';
import { AvatarsService } from './avatars.service.js';
import { UsersRepository } from './users.repository.js';

@Module({
  providers: [UsersRepository, AvatarsService],
  exports: [UsersRepository, AvatarsService],
})
export class UsersModule {}
