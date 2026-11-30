import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { PlayerSummary } from '../../contracts/accounts.contracts.js';
import { UserNotifier } from '../realtime/user-notifier.service.js';
import { looksLikePlayerId } from '../users/username-policy.js';
import { UsersRepository, type User } from '../users/users.repository.js';
import { PrivacyService } from './privacy.service.js';

/** Looks players up by user id or Player ID and renders them for other players. */
@Injectable()
export class PlayerDirectory {
  constructor(
    private readonly users: UsersRepository,
    private readonly privacy: PrivacyService,
    private readonly notifier: UserNotifier,
  ) {}

  /** Active player by user id or Player ID, or `null`. */
  find(idOrPlayerId: string): User | null {
    const v = idOrPlayerId.trim();
    return looksLikePlayerId(v) ? this.users.findByPlayerId(v) : this.users.findById(v);
  }

  /** Like `find`, but 404 (and 400 for yourself when `notSelf`). */
  require(idOrPlayerId: string, notSelf?: string): User {
    const u = this.find(idOrPlayerId);
    if (!u) throw new NotFoundException({ statusCode: 404, error: 'Not Found', message: 'Player not found', code: 'PLAYER_NOT_FOUND' });
    if (notSelf && u.id === notSelf) {
      throw new BadRequestException({ statusCode: 400, error: 'Bad Request', message: 'You cannot do that to yourself', code: 'CANNOT_TARGET_SELF' });
    }
    return u;
  }

  /** Online status as others may see it (`null` = hidden). */
  visibleOnline(userId: string): boolean | null {
    return this.privacy.showsOnline(userId) ? this.notifier.isOnline(userId) : null;
  }

  summary(user: User): PlayerSummary {
    return {
      userId: user.id,
      playerId: user.playerId,
      username: user.username,
      avatar: user.avatar,
      level: user.level,
      country: user.country,
      online: this.visibleOnline(user.id),
    };
  }

  /** Summaries for ids that are still active accounts. */
  summaries(ids: Iterable<string>): PlayerSummary[] {
    const out: PlayerSummary[] = [];
    for (const id of ids) {
      const u = this.users.findById(id);
      if (u) out.push(this.summary(u));
    }
    return out;
  }
}
