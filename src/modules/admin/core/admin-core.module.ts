import { Body, Controller, Get, HttpCode, Module, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Public } from '@nestjs/authentication';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { z } from 'zod';
import { ADMIN_ROLES } from '../../../contracts/admin.contracts.js';
import { AllowDuringMaintenance } from '../../app-config/maintenance.guard.js';
import { AdminAuditService } from './admin-audit.service.js';
import { AdminAuthGuard, AdminController, CurrentAdmin, RequirePermission, type AdminPrincipal } from './admin-auth.guard.js';
import { AdminAuthService } from './admin-auth.service.js';
import { roleMatrix } from './admin-roles.js';
import { AdminTokensService } from './admin-tokens.service.js';
import { AdminUsersRepository } from './admin-users.repository.js';
import { pageQuery } from './pagination.js';

const loginSchema = z.strictObject({ email: z.string().trim().min(3).max(254), password: z.string().min(1).max(128) });
const changePasswordSchema = z.strictObject({ currentPassword: z.string().min(1).max(128), newPassword: z.string().min(12).max(128) });
const role = z.enum(ADMIN_ROLES);
const createAdminSchema = z.strictObject({ email: z.email().max(254), name: z.string().trim().min(2).max(80), role });
const updateAdminSchema = z
  .strictObject({ name: z.string().trim().min(2).max(80).optional(), role: role.optional(), active: z.boolean().optional() })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
const adminId = z.uuid();
const auditQuery = z.strictObject({
  ...pageQuery,
  actor: z.string().max(254).optional(),
  action: z.string().max(64).optional(),
  target: z.string().max(128).optional(),
  targetType: z
    .enum(['PLAYER', 'ADMIN', 'TABLE', 'TABLE_TEMPLATE', 'WALLET', 'PURCHASE', 'TOURNAMENT', 'CLUB', 'REWARDS', 'EVENT', 'NEWS', 'BANNER', 'BROADCAST', 'TICKET', 'SETTINGS', 'APPEAL', 'SYSTEM'])
    .optional(),
});

/** POST /v1/admin/auth/login: public, throttled per IP. */
@Public()
@AllowDuringMaintenance()
@UseGuards(ThrottlerGuard)
@Controller('admin/auth')
export class AdminLoginController {
  constructor(private readonly auth: AdminAuthService) {}

  @Post('login')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  login(@Body({ schema: loginSchema }) body: z.infer<typeof loginSchema>, @Req() req: { ip?: string }) {
    return this.auth.login(body.email, body.password, req.ip ?? null);
  }
}

@AdminController('auth')
export class AdminSessionController {
  constructor(private readonly auth: AdminAuthService) {}

  @Get('me')
  me(@CurrentAdmin() admin: AdminPrincipal) {
    return this.auth.identity(admin);
  }

  @Post('change-password')
  @HttpCode(204)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async changePassword(@CurrentAdmin() admin: AdminPrincipal, @Body({ schema: changePasswordSchema }) body: z.infer<typeof changePasswordSchema>) {
    await this.auth.changePassword(admin, body.currentPassword, body.newPassword);
  }
}

@AdminController('roles')
export class AdminRolesController {
  @Get()
  matrix() {
    return roleMatrix();
  }
}

@AdminController('admins')
@RequirePermission('admins.manage')
export class AdminUsersController {
  constructor(private readonly auth: AdminAuthService) {}

  @Get()
  list() {
    return { items: this.auth.list() };
  }

  @Post()
  create(@CurrentAdmin() admin: AdminPrincipal, @Body({ schema: createAdminSchema }) body: z.infer<typeof createAdminSchema>) {
    return this.auth.create(admin, body);
  }

  @Patch(':adminId')
  update(@CurrentAdmin() admin: AdminPrincipal, @Param('adminId', { schema: adminId }) id: string, @Body({ schema: updateAdminSchema }) body: z.infer<typeof updateAdminSchema>) {
    return this.auth.update(admin, id, body);
  }

  @Post(':adminId/reset-password')
  @HttpCode(200)
  resetPassword(@CurrentAdmin() admin: AdminPrincipal, @Param('adminId', { schema: adminId }) id: string) {
    return this.auth.resetPassword(admin, id);
  }
}

@AdminController('audit')
@RequirePermission('audit.read')
export class AdminAuditController {
  constructor(private readonly audit: AdminAuditService) {}

  @Get()
  list(@Query({ schema: auditQuery }) q: z.infer<typeof auditQuery>) {
    return this.audit.list(q);
  }
}

/**
 * Admin identity, RBAC guard and the central audit log. Feature modules that
 * expose admin routes import this module for `AdminAuthGuard`.
 */
@Module({
  controllers: [AdminLoginController, AdminSessionController, AdminRolesController, AdminUsersController, AdminAuditController],
  providers: [AdminUsersRepository, AdminTokensService, AdminAuditService, AdminAuthService, AdminAuthGuard],
  exports: [AdminUsersRepository, AdminTokensService, AdminAuditService, AdminAuthService, AdminAuthGuard],
})
export class AdminCoreModule {}
