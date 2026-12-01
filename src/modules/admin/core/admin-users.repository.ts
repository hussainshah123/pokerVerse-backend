import { ConflictException, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { AdminRole, AdminUserView } from '../../../contracts/admin.contracts.js';

export interface AdminUser {
  id: string;
  email: string;
  name: string;
  role: AdminRole;
  active: boolean;
  mustChangePassword: boolean;
  createdAt: number;
  lastLoginAt: number | null;
  /** Bumped on password/role/status change: older admin tokens stop working. */
  tokenVersion: number;
}

interface AdminRow extends AdminUser {
  passwordHash: string;
}

export function normalizeAdminEmail(email: string): string {
  return email.trim().toLowerCase().normalize('NFC');
}

/**
 * Admin accounts (console staff), separate from players. In memory; target
 * table `admin_users`. The password hash never leaves this class.
 */
@Injectable()
export class AdminUsersRepository {
  private readonly byId = new Map<string, AdminRow>();
  private readonly byEmail = new Map<string, string>();

  create(input: { email: string; name: string; role: AdminRole; passwordHash: string; mustChangePassword: boolean }, now = Date.now()): AdminUser {
    const email = normalizeAdminEmail(input.email);
    if (this.byEmail.has(email)) throw new ConflictException({ statusCode: 409, message: 'An admin with this email exists', code: 'ADMIN_EXISTS' });
    const row: AdminRow = {
      id: randomUUID(),
      email,
      name: input.name.trim(),
      role: input.role,
      active: true,
      mustChangePassword: input.mustChangePassword,
      createdAt: now,
      lastLoginAt: null,
      tokenVersion: 0,
      passwordHash: input.passwordHash,
    };
    this.byId.set(row.id, row);
    this.byEmail.set(email, row.id);
    return this.public(row);
  }

  findById(id: string): AdminUser | null {
    const row = this.byId.get(id);
    return row ? this.public(row) : null;
  }

  findByEmail(email: string): AdminUser | null {
    const id = this.byEmail.get(normalizeAdminEmail(email));
    return id ? this.findById(id) : null;
  }

  /** Credentials of an ACTIVE admin only. */
  credentials(email: string): { admin: AdminUser; passwordHash: string } | null {
    const id = this.byEmail.get(normalizeAdminEmail(email));
    const row = id ? this.byId.get(id) : undefined;
    if (!row || !row.active) return null;
    return { admin: this.public(row), passwordHash: row.passwordHash };
  }

  passwordHashOf(id: string): string | null {
    return this.byId.get(id)?.passwordHash ?? null;
  }

  list(): AdminUser[] {
    return [...this.byId.values()].sort((a, b) => a.createdAt - b.createdAt).map((r) => this.public(r));
  }

  count(): number {
    return this.byId.size;
  }

  activeSuperAdmins(): number {
    return [...this.byId.values()].filter((r) => r.active && r.role === 'SUPER_ADMIN').length;
  }

  update(id: string, patch: Partial<Pick<AdminUser, 'name' | 'role' | 'active' | 'mustChangePassword' | 'lastLoginAt'>>): AdminUser | null {
    const row = this.byId.get(id);
    if (!row) return null;
    const revoke = (patch.role !== undefined && patch.role !== row.role) || (patch.active === false && row.active);
    Object.assign(row, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));
    if (revoke) row.tokenVersion++;
    return this.public(row);
  }

  setPassword(id: string, passwordHash: string, mustChange: boolean): void {
    const row = this.byId.get(id);
    if (!row) return;
    row.passwordHash = passwordHash;
    row.mustChangePassword = mustChange;
    row.tokenVersion++;
  }

  private public(row: AdminRow): AdminUser {
    const { passwordHash: _omit, ...admin } = row;
    return { ...admin };
  }
}

export function adminView(a: AdminUser): AdminUserView {
  return {
    id: a.id,
    email: a.email,
    name: a.name,
    role: a.role,
    active: a.active,
    mustChangePassword: a.mustChangePassword,
    createdAt: a.createdAt,
    lastLoginAt: a.lastLoginAt,
  };
}
