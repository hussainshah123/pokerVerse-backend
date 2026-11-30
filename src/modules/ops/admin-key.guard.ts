import { ForbiddenException, Injectable, UnauthorizedException, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';

/**
 * Interim admin auth for ops endpoints: `x-admin-key` must equal ADMIN_API_KEY
 * (timing-safe). With ADMIN_API_KEY unset, admin endpoints are disabled (403).
 * Use with @Public() so the user-token guard doesn't ask for a bearer token.
 */
@Injectable()
export class AdminKeyGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const expected = process.env.ADMIN_API_KEY ?? '';
    if (expected.length < 16) throw new ForbiddenException('Admin API is disabled');
    const req = ctx.switchToHttp().getRequest<{ headers: Record<string, string | string[] | undefined> }>();
    const raw = req.headers['x-admin-key'];
    const given = typeof raw === 'string' ? raw : '';
    if (given.length !== expected.length || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) {
      throw new UnauthorizedException('Invalid admin key');
    }
    return true;
  }
}
