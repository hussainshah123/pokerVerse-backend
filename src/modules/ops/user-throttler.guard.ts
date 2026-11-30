import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

/**
 * Rate limit per signed-in user (falls back to IP). Mobile carriers put many
 * players behind one IP, so per-user keys avoid throttling strangers together.
 * Uses the global ThrottlerModule limits unless a route sets @Throttle().
 */
@Injectable()
export class UserThrottlerGuard extends ThrottlerGuard {
  protected override async getTracker(req: Record<string, any>): Promise<string> {
    const id = req.user?.id;
    return typeof id === 'string' ? `user:${id}` : String(req.ip ?? 'unknown');
  }
}
