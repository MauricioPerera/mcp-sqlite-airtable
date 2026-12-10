import * as z from 'zod/v4';

export const USER_TOKEN_PREFIX = 'mcp_u_';

export const PERMISSION_ACTIONS = [
  'read',
  'create',
  'update',
  'delete',
  'schema',
  'sql',
  'events',
  'automations',
  'admin',
] as const;

export type PermissionAction = (typeof PERMISSION_ACTIONS)[number];

export const PermissionActionSchema = z.enum(PERMISSION_ACTIONS);

export const USER_ROLES = ['admin', 'read_write', 'read_only', 'custom'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const UserRoleSchema = z.enum(USER_ROLES);

export const TableRuleSchema = z.object({
  table: z.string().min(1).max(160),
  actions: z.array(PermissionActionSchema),
});

export type TableRule = z.infer<typeof TableRuleSchema>;

export const UserPermissionsSchema = z.object({
  actions: z.array(PermissionActionSchema).default(['read']),
  allowedBases: z.array(z.string().min(1)).default(['*']),
  allowedTables: z.array(z.string().min(1)).default(['*']),
  tableRules: z.array(TableRuleSchema).default([]),
  allowRawSql: z.boolean().default(false),
});

export type UserPermissions = z.infer<typeof UserPermissionsSchema>;

export interface UserPermissionsOverride {
  actions?: PermissionAction[];
  allowedBases?: string[];
  allowedTables?: string[];
  tableRules?: TableRule[];
  allowRawSql?: boolean;
}

export const IdentityTypeSchema = z.enum(['human', 'mcp_client', 'legacy']);
export type IdentityType = z.infer<typeof IdentityTypeSchema>;

export interface UserRecord {
  identityType: IdentityType;
  id: string;
  name: string;
  description?: string;
  tokenPrefix: string;
  role: UserRole;
  permissions: UserPermissions;
  enabled: boolean;
  expiresAt?: string;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
  hasPassword?: boolean;
}

export interface AuthPrincipal {
  resolveCurrent?: () => AuthPrincipal | null;
  authorizationId?:string;
  id: string;
  name: string;
  role: UserRole;
  isRootAdmin: boolean;
  permissions: UserPermissions;
}

export interface PermissionScope {
  baseId?: string;
  table?: string;
  physicalTable?: string;
}

export const ROOT_ADMIN_PERMISSIONS: UserPermissions = {
  actions: [...PERMISSION_ACTIONS],
  allowedBases: ['*'],
  allowedTables: ['*'],
  tableRules: [],
  allowRawSql: true,
};

export const ROOT_ADMIN_PRINCIPAL: AuthPrincipal = {
  id: 'root',
  name: 'root-admin',
  role: 'admin',
  isRootAdmin: true,
  permissions: ROOT_ADMIN_PERMISSIONS,
};

function dedupeStrings(items: string[], fallback: string[] = []): string[] {
  const cleaned = [...new Set(items.map((s) => s.trim()).filter(Boolean))];
  return cleaned.length > 0 ? cleaned : fallback;
}

export function buildPermissionsFromRole(
  role: UserRole,
  overrides?: UserPermissionsOverride,
): UserPermissions {
  let defaultActions: PermissionAction[];
  let defaultAllowRawSql = false;

  switch (role) {
    case 'admin':
      defaultActions = [...PERMISSION_ACTIONS];
      defaultAllowRawSql = true;
      break;
    case 'read_write':
      defaultActions = ['read', 'create', 'update', 'delete', 'events'];
      break;
    case 'read_only':
      defaultActions = ['read', 'events'];
      break;
    case 'custom':
      defaultActions = overrides?.actions ?? ['read'];
      break;
  }

  const actions = overrides?.actions !== undefined
    ? [...new Set(overrides.actions)]
    : defaultActions;

  // Fail-closed: if caller explicitly passes [], preserve empty deny-all list rather than widening to ['*']
  const allowedBases = overrides?.allowedBases !== undefined
    ? dedupeStrings(overrides.allowedBases, [])
    : ['*'];

  const allowedTables = overrides?.allowedTables !== undefined
    ? dedupeStrings(overrides.allowedTables, [])
    : ['*'];

  const tableRules = (overrides?.tableRules ?? []).map((rule) => ({
    table: rule.table.trim(),
    actions: [...new Set(rule.actions)],
  }));

  const allowRawSql = overrides?.allowRawSql ?? defaultAllowRawSql;

  return {
    actions,
    allowedBases,
    allowedTables,
    tableRules,
    allowRawSql,
  };
}

export function parsePhysicalTableScope(physicalTable: string): {
  baseId: string;
  table: string;
} {
  const idx = physicalTable.indexOf('__');
  if (idx > 0 && idx < physicalTable.length - 2) {
    return {
      baseId: physicalTable.slice(0, idx),
      table: physicalTable.slice(idx + 2),
    };
  }
  return {
    baseId: 'default',
    table: physicalTable,
  };
}

function matchesBaseList(allowedBases: string[], baseId: string): boolean {
  if (allowedBases.includes('*')) return true;
  return allowedBases.includes(baseId);
}

function matchesTableList(
  allowedTables: string[],
  scope: { baseId?: string; table?: string; physicalTable?: string },
): boolean {
  if (allowedTables.includes('*')) return true;

  const candidates = new Set<string>();
  if (scope.table) candidates.add(scope.table);
  if (scope.physicalTable) candidates.add(scope.physicalTable);
  if (scope.table && scope.baseId) {
    candidates.add(`${scope.baseId}.${scope.table}`);
    candidates.add(`${scope.baseId}__${scope.table}`);
    if (scope.baseId === 'default') {
      candidates.add(scope.table);
    }
  }

  for (const cand of candidates) {
    if (allowedTables.includes(cand)) {
      return true;
    }
  }
  return false;
}

function findMatchingTableRule(
  tableRules: TableRule[],
  scope: { baseId?: string; table?: string; physicalTable?: string },
): TableRule | undefined {
  if (tableRules.length === 0) return undefined;

  const exactCandidates: string[] = [];
  if (scope.table && scope.baseId) {
    exactCandidates.push(`${scope.baseId}.${scope.table}`);
    exactCandidates.push(`${scope.baseId}__${scope.table}`);
  }
  if (scope.physicalTable) {
    exactCandidates.push(scope.physicalTable);
  }
  if (scope.table) {
    exactCandidates.push(scope.table);
  }

  for (const cand of exactCandidates) {
    const exact = tableRules.find((r) => r.table === cand);
    if (exact) return exact;
  }

  return tableRules.find((r) => r.table === '*');
}

export function isGlobalAdminPrincipal(principal: AuthPrincipal): boolean {
  if (principal.isRootAdmin) return true;
  const perms = principal.permissions;
  return (
    perms.actions.includes('admin') &&
    perms.allowedBases.includes('*') &&
    perms.allowedTables.includes('*') &&
    perms.tableRules.length === 0
  );
}

export function hasUnrestrictedTableScope(
  principal: AuthPrincipal,
  requiredActions: PermissionAction[] = [],
  baseId?: string,
): boolean {
  if (isGlobalAdminPrincipal(principal)) return true;
  const perms = principal.permissions;
  if (baseId) {
    if (!matchesBaseList(perms.allowedBases, baseId)) return false;
  } else if (!perms.allowedBases.includes('*')) {
    return false;
  }
  if (!perms.allowedTables.includes('*')) return false;
  for (const act of requiredActions) {
    if (!perms.actions.includes(act)) return false;
    if (perms.tableRules.some((r) => !r.actions.includes(act))) return false;
  }
  return true;
}

export function canPerform(
  principal: AuthPrincipal,
  action: PermissionAction,
  scope?: PermissionScope,
): boolean {
  if (isGlobalAdminPrincipal(principal)) {
    return true;
  }

  const normalizedScope: { baseId?: string; table?: string; physicalTable?: string } = {
    ...(scope ?? {}),
  };

  if (normalizedScope.physicalTable && !normalizedScope.table) {
    const parsed = parsePhysicalTableScope(normalizedScope.physicalTable);
    normalizedScope.baseId = normalizedScope.baseId ?? parsed.baseId;
    normalizedScope.table = parsed.table;
  }

  const perms = principal.permissions;

  if (action === 'admin') {
    // Unscoped admin checks (e.g. auth_* user management) require a global unrestricted admin
    if (!normalizedScope.baseId && !normalizedScope.table && !normalizedScope.physicalTable) {
      return false;
    }
  }

  if (normalizedScope.baseId && !matchesBaseList(perms.allowedBases, normalizedScope.baseId)) {
    return false;
  }

  if (normalizedScope.table || normalizedScope.physicalTable) {
    const matchedRule = findMatchingTableRule(perms.tableRules, normalizedScope);
    if (matchedRule) {
      if (matchedRule.table === '*') {
        // Regla wildcard aplica solo si la tabla también está en allowedTables
        if (!matchesTableList(perms.allowedTables, normalizedScope)) {
          return false;
        }
      }
      return matchedRule.actions.includes(action);
    }

    if (!matchesTableList(perms.allowedTables, normalizedScope)) {
      return false;
    }
  } else if (action === 'admin' && (!perms.allowedTables.includes('*') || perms.tableRules.length > 0)) {
    return false;
  }

  return perms.actions.includes(action);
}

export function assertPermission(
  principal: AuthPrincipal,
  action: PermissionAction,
  scope?: PermissionScope,
): void {
  if (!canPerform(principal, action, scope)) {
    const target = scope?.table ?? scope?.physicalTable ?? scope?.baseId ?? 'global';
    throw new Error(
      `Permiso denegado: el usuario "${principal.name}" (rol=${principal.role}) no tiene permiso "${action}" sobre "${target}".`,
    );
  }
}

export function canReadPhysicalTable(
  principal: AuthPrincipal,
  physicalTable: string,
): boolean {
  return canPerform(principal, 'read', { physicalTable });
}
