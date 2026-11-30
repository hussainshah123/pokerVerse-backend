import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

/**
 * Counts per signed-in user instead of per IP (players behind one NAT or
 * carrier gateway don't share a budget). Use it with `@UseGuards()` on routes
 * behind the global authentication guard, which has set `request.user`.
 */
@Injectable()
export class UserThrottlerGuard extends ThrottlerGuard {
  protected override async getTracker(req: Record<string, any>): Promise<string> {
    const id = (req.user as { id?: string } | undefined)?.id;
    return id ? `user:${id}` : `ip:${String(req.ip)}`;
  }
}

/** The `sid` claim of the bearer token the guard already verified (no re-verification). */
export function sessionIdFromRequest(req: { headers: Record<string, unknown> }): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return undefined;
  const payload = auth.slice(7).split('.')[1];
  if (!payload) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sid?: unknown };
    return typeof claims.sid === 'string' ? claims.sid : undefined;
  } catch {
    return undefined;
  }
}
