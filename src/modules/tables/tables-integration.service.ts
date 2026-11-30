import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { Subscription } from 'rxjs';
import { SocialService } from '../social/social.service.js';
import { UsersRepository } from '../users/users.repository.js';
import { InvitesService } from './invites.service.js';
import { TablesService } from './tables.service.js';

/** Hooks the table runtime into accounts/social: friends for matchmaking, account deletion cleanup. */
@Injectable()
export class TablesIntegration implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(TablesIntegration.name);
  private sub: Subscription | null = null;

  constructor(
    private readonly tables: TablesService,
    private readonly invites: InvitesService,
    private readonly social: SocialService,
    private readonly users: UsersRepository,
  ) {}

  onModuleInit(): void {
    this.tables.setFriendsLookup((userId) => this.social.friendViews(userId).map((f) => f.userId));
    this.sub = this.users.deletions.subscribe((userId) => {
      try {
        this.invites.forgetUser(userId);
        this.tables.forgetUser(userId);
      } catch (e) {
        this.log.error(`Table cleanup after account deletion failed: ${(e as Error).message}`);
      }
    });
  }

  onModuleDestroy(): void {
    this.sub?.unsubscribe();
  }
}
