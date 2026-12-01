import {
  ADMIN_PERMISSIONS,
  ADMIN_ROLES,
  ROLE_PERMISSIONS,
  type AdminPermission,
  type AdminRole,
  type RoleMatrixResponse,
} from '../../../contracts/admin.contracts.js';

export { ADMIN_PERMISSIONS, ADMIN_ROLES, ROLE_PERMISSIONS, type AdminPermission, type AdminRole };

const SETS: Record<AdminRole, ReadonlySet<AdminPermission>> = Object.fromEntries(
  ADMIN_ROLES.map((r) => [r, new Set(ROLE_PERMISSIONS[r])]),
) as unknown as Record<AdminRole, ReadonlySet<AdminPermission>>;

/** Spec §16.1 role matrix (source: ROLE_PERMISSIONS in the admin contract). */
export function roleHas(role: AdminRole, permission: AdminPermission): boolean {
  return SETS[role]?.has(permission) ?? false;
}

export function permissionsOf(role: AdminRole): AdminPermission[] {
  return ADMIN_PERMISSIONS.filter((p) => SETS[role]?.has(p));
}

export function roleMatrix(): RoleMatrixResponse {
  return {
    roles: [...ADMIN_ROLES],
    permissions: [...ADMIN_PERMISSIONS],
    matrix: Object.fromEntries(ADMIN_ROLES.map((r) => [r, permissionsOf(r)])) as unknown as Record<AdminRole, AdminPermission[]>,
  };
}

/** `jane.doe@example.com` → `j***@example.com` (roles without players.read). */
export function maskEmail(email: string | null): string | null {
  if (!email) return email;
  const at = email.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${email[0]}***${email.slice(at)}`;
}
