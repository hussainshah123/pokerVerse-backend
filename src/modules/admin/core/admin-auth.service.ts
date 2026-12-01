import { ConflictException, Injectable, Logger, NotFoundException, UnauthorizedException, type OnModuleInit } from '@nestjs/common';
import { PasswordHasher } from '@nestjs/authentication';
import { randomBytes } from 'node:crypto';
import type {
  AdminIdentity,
  AdminLoginResponse,
  AdminRole,
  AdminUserView,
  CreateAdminResponse,
  UpdateAdminRequest,
} from '../../../contracts/admin.contracts.js';
import { AdminAuditService } from './admin-audit.service.js';
import { auditActor, type AdminPrincipal } from './admin-auth.guard.js';
import { permissionsOf } from './admin-roles.js';
import { ADMIN_TOKEN_TTL_SECONDS, AdminTokensService } from './admin-tokens.service.js';
import { adminView, AdminUsersRepository, type AdminUser } from './admin-users.repository.js';

export const DEV_BOOTSTRAP_EMAIL = 'admin@pokerverse.local';
export const DEV_BOOTSTRAP_PASSWORD = 'ChangeMe!2026';

/** 20 chars from an unambiguous alphabet, plus a symbol and a digit. */
export function temporaryPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(20);
  let out = '';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return `${out}#7`;
}

@Injectable()
export class AdminAuthService implements OnModuleInit {
  private readonly log = new Logger(AdminAuthService.name);

  constructor(
    private readonly admins: AdminUsersRepository,
    private readonly hasher: PasswordHasher,
    private readonly tokens: AdminTokensService,
    private readonly audit: AdminAuditService,
  ) {}

  /**
   * Bootstrap SUPER_ADMIN from ADMIN_BOOTSTRAP_EMAIL / ADMIN_BOOTSTRAP_PASSWORD.
   * Unset: outside production a dev account (admin@pokerverse.local /
   * ChangeMe!2026, must change password) with a warning; in production none.
   */
  async onModuleInit(): Promise<void> {
    await this.bootstrap(process.env);
  }

  async bootstrap(env: Record<string, string | undefined>): Promise<AdminUser | null> {
    let email = env.ADMIN_BOOTSTRAP_EMAIL?.trim();
    let password = env.ADMIN_BOOTSTRAP_PASSWORD ?? '';
    let mustChange = false;
    if (!email || !password) {
      if (env.NODE_ENV === 'production') {
        this.log.warn('ADMIN_BOOTSTRAP_EMAIL / ADMIN_BOOTSTRAP_PASSWORD are unset: no admin account was created (x-admin-key break-glass only).');
        return null;
      }
      this.log.warn(`ADMIN_BOOTSTRAP_EMAIL / ADMIN_BOOTSTRAP_PASSWORD are unset: created dev SUPER_ADMIN ${DEV_BOOTSTRAP_EMAIL} (development only, change the password).`);
      email = DEV_BOOTSTRAP_EMAIL;
      password = DEV_BOOTSTRAP_PASSWORD;
      mustChange = true;
    } else if (password.length < 12) {
      this.log.error('ADMIN_BOOTSTRAP_PASSWORD must be at least 12 characters: no bootstrap admin was created.');
      return null;
    }
    const existing = this.admins.findByEmail(email);
    if (existing) return existing;
    const admin = this.admins.create({ email, name: 'Super Admin', role: 'SUPER_ADMIN', passwordHash: await this.hasher.hash(password), mustChangePassword: mustChange });
    this.audit.record({ id: 'system', email: 'system', role: null }, { action: 'ADMIN_BOOTSTRAP', targetType: 'ADMIN', targetId: admin.id, after: { email: admin.email, role: admin.role } });
    return admin;
  }

  identity(a: AdminUser | AdminPrincipal): AdminIdentity {
    const stored = 'mustChangePassword' in a ? a : this.admins.findById(a.id);
    return {
      id: a.id,
      email: a.email,
      name: a.name,
      role: a.role,
      permissions: permissionsOf(a.role),
      mustChangePassword: stored && 'mustChangePassword' in stored ? stored.mustChangePassword : false,
    };
  }

  /** Same 401 for unknown email, wrong password and deactivated admin; always one hash check. */
  async login(email: string, password: string, ip: string | null): Promise<AdminLoginResponse> {
    const found = this.admins.credentials(email);
    const valid = await this.hasher.verify(password, found?.passwordHash);
    if (!valid || !found) throw new UnauthorizedException('Invalid email or password');
    if (this.hasher.needsRehash(found.passwordHash)) this.admins.setPassword(found.admin.id, await this.hasher.hash(password), found.admin.mustChangePassword);
    const admin = this.admins.update(found.admin.id, { lastLoginAt: Date.now() })!;
    this.audit.record({ id: admin.id, email: admin.email, role: admin.role, ip }, { action: 'ADMIN_LOGIN', targetType: 'ADMIN', targetId: admin.id });
    return {
      accessToken: this.tokens.sign({ sub: admin.id, role: admin.role, ver: admin.tokenVersion }),
      expiresIn: ADMIN_TOKEN_TTL_SECONDS,
      admin: this.identity(admin),
    };
  }

  async changePassword(principal: AdminPrincipal, current: string, next: string): Promise<void> {
    if (principal.breakGlass) throw new ConflictException({ statusCode: 409, message: 'The break-glass key has no password', code: 'BREAK_GLASS' });
    const hash = this.admins.passwordHashOf(principal.id);
    const ok = await this.hasher.verify(current, hash ?? undefined);
    if (!ok || !hash) throw new UnauthorizedException('Current password is incorrect');
    if (current === next) throw new ConflictException({ statusCode: 409, message: 'Choose a new password', code: 'PASSWORD_REUSED' });
    this.admins.setPassword(principal.id, await this.hasher.hash(next), false);
    this.audit.record(auditActor(principal), { action: 'ADMIN_PASSWORD_CHANGE', targetType: 'ADMIN', targetId: principal.id });
  }

  list(): AdminUserView[] {
    return this.admins.list().map(adminView);
  }

  async create(actor: AdminPrincipal, input: { email: string; name: string; role: AdminRole }): Promise<CreateAdminResponse> {
    const temp = temporaryPassword();
    const admin = this.admins.create({ ...input, passwordHash: await this.hasher.hash(temp), mustChangePassword: true });
    this.audit.record(auditActor(actor), { action: 'ADMIN_CREATE', targetType: 'ADMIN', targetId: admin.id, after: { email: admin.email, name: admin.name, role: admin.role } });
    return { admin: adminView(admin), temporaryPassword: temp };
  }

  update(actor: AdminPrincipal, id: string, patch: UpdateAdminRequest): AdminUserView {
    const before = this.admins.findById(id);
    if (!before) throw new NotFoundException('Admin not found');
    const demotes = (patch.role !== undefined && patch.role !== 'SUPER_ADMIN') || patch.active === false;
    if (demotes && id === actor.id) throw new ConflictException({ statusCode: 409, message: 'You cannot demote or deactivate yourself', code: 'SELF_LOCKOUT' });
    if (demotes && before.role === 'SUPER_ADMIN' && before.active && this.admins.activeSuperAdmins() <= 1) {
      throw new ConflictException({ statusCode: 409, message: 'Keep at least one active SUPER_ADMIN', code: 'LAST_SUPER_ADMIN' });
    }
    const after = this.admins.update(id, patch)!;
    this.audit.record(auditActor(actor), {
      action: 'ADMIN_UPDATE',
      targetType: 'ADMIN',
      targetId: id,
      before: { name: before.name, role: before.role, active: before.active },
      after: { name: after.name, role: after.role, active: after.active },
    });
    return adminView(after);
  }

  async resetPassword(actor: AdminPrincipal, id: string): Promise<CreateAdminResponse> {
    const admin = this.admins.findById(id);
    if (!admin) throw new NotFoundException('Admin not found');
    const temp = temporaryPassword();
    this.admins.setPassword(id, await this.hasher.hash(temp), true);
    this.audit.record(auditActor(actor), { action: 'ADMIN_PASSWORD_RESET', targetType: 'ADMIN', targetId: id });
    return { admin: adminView(this.admins.findById(id)!), temporaryPassword: temp };
  }
}
