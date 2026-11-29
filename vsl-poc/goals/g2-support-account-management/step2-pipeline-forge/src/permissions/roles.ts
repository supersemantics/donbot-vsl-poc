export type Role = 'viewer' | 'support' | 'admin';

export type Permission = 'tickets:read' | 'tickets:write' | 'users:read' | 'users:write';

export const ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>> = {
  viewer: ['tickets:read'],
  support: ['tickets:read', 'tickets:write', 'users:read', 'users:write'],
  admin: ['tickets:read', 'tickets:write', 'users:read', 'users:write'],
};

export function can(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}
