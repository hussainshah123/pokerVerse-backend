import { Injectable, SetMetadata, ServiceUnavailableException, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppConfigService } from './app-config.service.js';

const ALLOW_KEY = 'pokerverse:allowDuringMaintenance';

/** Keeps a route (or every route of a controller) open while maintenance is on. */
export const AllowDuringMaintenance = () => SetMetadata(ALLOW_KEY, true);

/** Paths outside our controllers that stay up: probes. */
const OPEN_PATHS = ['/health'];

/**
 * During maintenance, HTTP routes answer 503 `{ code: 'MAINTENANCE' }` unless
 * marked `@AllowDuringMaintenance()` (app config, token refresh, sign-out,
 * support) or a health probe. Socket messages are not touched here: the
 * gateway refuses new table joins itself.
 */
@Injectable()
export class MaintenanceGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly appConfig: AppConfigService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;
    const m = this.appConfig.maintenance();
    if (!m.active) return true;
    if (this.reflector.getAllAndOverride<boolean>(ALLOW_KEY, [context.getHandler(), context.getClass()])) return true;
    const path = String(context.switchToHttp().getRequest<{ path?: string }>().path ?? '');
    if (OPEN_PATHS.some((p) => path === p || path.startsWith(`${p}/`))) return true;
    throw new ServiceUnavailableException({
      statusCode: 503,
      error: 'Service Unavailable',
      message: m.message,
      code: 'MAINTENANCE',
      until: m.until,
    });
  }
}
