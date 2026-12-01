import { Injectable } from '@nestjs/common';
import { AuthenticationRegistry, JwtBearerProvider, type JwtClaims } from '@nestjs/authentication';
import { UserActivityService } from '../users/user-activity.service.js';
import { UsersRepository, type User } from '../users/users.repository.js';
import { SessionsService } from './sessions.service.js';

declare module '@nestjs/authentication' {
  interface AuthenticationTypes {
    user: User;
  }
}

/**
 * `Authorization: Bearer <jwt>` over HTTP, and `handshake.auth.token` over
 * Socket.IO. Loads the user on every request so suspensions and deletions
 * apply at once, and refuses tokens of a signed-out session (`sid` claim).
 */
@Injectable()
export class JwtAuth extends JwtBearerProvider<User> {
  constructor(
    private readonly users: UsersRepository,
    private readonly sessions: SessionsService,
    private readonly activity: UserActivityService,
    registry: AuthenticationRegistry,
  ) {
    super();
    registry.registerProvider(this, { order: 1 });
  }

  validate({ sub, sid }: JwtClaims) {
    if (this.sessions.isRevoked(sid)) return null;
    const user = sub ? this.users.findById(sub) : null;
    // lastSeenAt + active day (throttled to once a minute inside).
    if (user) this.activity.touch(user.id);
    return user;
  }
}
