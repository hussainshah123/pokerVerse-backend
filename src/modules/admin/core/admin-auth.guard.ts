import {
  applyDecorators,
  Controller,
  createParamDecorator,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  UseGuards,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Public } from '@nestjs/authentication';
import { timingSafeEqual } from 'node:crypto';
import type { AdminPermission, AdminRole } from '../../../contracts/admin.contracts.js';
import { AllowDuringMaintenance } from '../../app-config/maintenance.guard.js';
import { maskEmail, permissionsOf, roleHas } from './admin-roles.js';
import { AdminTokensService } from './admin-tokens.service.js';
import { AdminUsersRepository } from './admin-users.repository.js';
import type { AuditActor } from './admin-audit.service.js';

const PERMISSION_KEY = 'pokerverse:adminPermission';

/** The signed-in staff member (`request.admin`). */
export interface AdminPrincipal {
  id: string;
  email: string;
  name: string;
  role: AdminRole;
  /** x-admin-key break-glass access (acts as SUPER_ADMIN). */
  breakGlass: boolean;
  ip: string | null;
  can(permission: AdminPermission): boolean;
}

export const BREAK_GLASS_ID = 'break-glass';

/** Route needs this permission (on top of a valid admin credential). */
export const RequirePermission = (permission: AdminPermission) => SetMetadata(PERMISSION_KEY, permission);

/** `@CurrentAdmin() admin: AdminPrincipal` */
export const CurrentAdmin = createParamDecorator((_: unknown, ctx: ExecutionContext): AdminPrincipal => {
  const admin = ctx.switchToHttp().getRequest<{ admin?: AdminPrincipal }>().admin;
  if (!admin) throw new UnauthorizedException('Admin authentication required');
  return admin;
});

/**
 * An admin console controller under /v1/admin/<path>: bypasses player auth
 * (`@Public()`), stays up during maintenance, and requires an admin
 * credential through AdminAuthGuard.
 */
export function AdminController(path: string): ClassDecorator {
  return applyDecorators(Controller(`admin/${path}`), Public(), AllowDuringMaintenance(), UseGuards(AdminAuthGuard));
}

export function auditActor(a: AdminPrincipal): AuditActor {
  return { id: a.id, email: a.email, role: a.role, ip: a.ip };
}

/** Email as this admin may see it (masked without players.read). */
export function emailFor(a: AdminPrincipal, email: string | null): string | null {
  return a.can('players.read') ? email : maskEmail(email);
}

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

type Req = { headers: Record<string, string | string[] | undefined>; ip?: string; admin?: AdminPrincipal };

/**
 * Admin RBAC guard (spec §16.1):
 * - `Authorization: Bearer <admin token>` → the admin, loaded per request
 *   (deactivation, role and password changes apply at once via `ver`);
 * - `x-admin-key: <ADMIN_API_KEY>` (≥ 16 chars) → SUPER_ADMIN break-glass;
 * - else 401. A missing permission is 403 ADMIN_PERMISSION_DENIED.
 */
@Injectable()
export class AdminAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: AdminTokensService,
    private readonly admins: AdminUsersRepository,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Req>();
    const principal = await this.authenticate(req);
    req.admin = principal;
    const permission = this.reflector.getAllAndOverride<AdminPermission | undefined>(PERMISSION_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (permission && !principal.can(permission)) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'ADMIN_PERMISSION_DENIED',
        message: `Your role (${principal.role}) lacks ${permission}`,
        permission,
      });
    }
    return true;
  }

  private async authenticate(req: Req): Promise<AdminPrincipal> {
    const ip = typeof req.ip === 'string' ? req.ip : null;
    const rawKey = req.headers['x-admin-key'];
    if (rawKey !== undefined) {
      const expected = process.env.ADMIN_API_KEY ?? '';
      if (expected.length < 16) throw new UnauthorizedException('Admin key access is disabled');
      if (typeof rawKey !== 'string' || !sameSecret(rawKey, expected)) throw new UnauthorizedException('Invalid admin key');
      return { id: BREAK_GLASS_ID, email: BREAK_GLASS_ID, name: 'Break-glass key', role: 'SUPER_ADMIN', breakGlass: true, ip, can: () => true };
    }
    const auth = req.headers.authorization;
    const header = typeof auth === 'string' ? auth : '';
    const m = /^Bearer\s+(\S{10,4096})$/i.exec(header);
    if (!m) throw new UnauthorizedException('Admin authentication required');
    const claims = await this.tokens.verify(m[1]);
    const admin = claims ? this.admins.findById(claims.sub) : null;
    if (!claims || !admin || !admin.active || admin.tokenVersion !== claims.ver) throw new UnauthorizedException('Invalid or expired admin token');
    const role = admin.role;
    return { id: admin.id, email: admin.email, name: admin.name, role, breakGlass: false, ip, can: (p) => roleHas(role, p) };
  }
}

export { permissionsOf };
