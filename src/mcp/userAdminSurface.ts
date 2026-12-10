import * as z from 'zod/v4';
import { createHash } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/server';
import type { SqliteStoreCore } from '../db/sqliteStoreCore.js';
import type { AuthStore } from '../auth/authStore.js';
import { assertPermission, buildPermissionsFromRole, canPerform, IdentityTypeSchema, PERMISSION_ACTIONS, PermissionActionSchema, TableRuleSchema, UserRoleSchema, type AuthPrincipal, type UserRecord } from '../auth/authTypes.js';
import { usersHtml } from './userAdminWidget.js';

export const USERS_UI_URI = 'ui://agentbase/users-v2.html';
export function userRevision(user: UserRecord): string {
  const { lastUsedAt: _, ...policy } = user;
  return createHash('sha256').update(JSON.stringify(policy)).digest('hex');
}
const permissions = z.object({ actions: z.array(PermissionActionSchema), allowedBases: z.array(z.string().min(1).max(160)), allowedTables: z.array(z.string().min(1).max(160)), tableRules: z.array(TableRuleSchema).max(100), allowRawSql: z.boolean() });
export function attachUserAdminSurface(mcp: McpServer, store: SqliteStoreCore, auth: AuthStore, principal: () => AuthPrincipal) {
  const read = () => {
    assertPermission(principal(), 'admin');
    return { users: auth.listUsers().map(u => ({ ...u, revision: userRevision(u) })), actorId: principal().id,
      tables: store.listTables().map(t => t.name), roles: ['read_only', 'read_write', 'admin', 'custom'].map(role => ({ role, permissions: buildPermissionsFromRole(UserRoleSchema.parse(role)) })), actions: [...PERMISSION_ACTIONS] };
  };
  const output = (data: Record<string, unknown>, meta?: Record<string, unknown>) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data, ...(meta ? { _meta: meta } : {}) });
  const fresh = (id: string, revision: string) => {
    assertPermission(principal(), 'admin');
    const user = auth.getUserByNameOrId(id);
    if (!user) throw new Error('La identidad ya no existe. Actualiza el panel.');
    if (userRevision(user) !== revision) throw new Error('Hay cambios posteriores. Actualiza el panel antes de guardar; tu borrador se conserva.');
    return user;
  };
  for (const [name, title, entrypoints] of [
    ['agentbase_users_panel', 'Usuarios y accesos de AgentBase', [{ type: 'thread' }]],
    ['agentbase_show_users', 'Mostrar usuarios y accesos', []],
  ] as const) mcp.registerTool(name, { title, description: 'Abre la administración visual de usuarios finales y clientes MCP, roles, permisos por base/tabla, caducidad y credenciales. Solo administradores globales. Invocarla no modifica accesos.', inputSchema: z.object({}), annotations: { readOnlyHint: true, destructiveHint: false }, _meta: { ui: { resourceUri: USERS_UI_URI }, 'openai/ui': { entrypoints } } }, async () => output(read()));
  for (const resourceUri of [USERS_UI_URI, 'ui://agentbase/users-v1.html']) mcp.registerResource(resourceUri === USERS_UI_URI ? 'agentbase-users' : 'agentbase-users-v1', resourceUri, { title: 'Usuarios y accesos', mimeType: 'text/html;profile=mcp-app' }, async () => {
    assertPermission(principal(), 'admin');
    return { contents: [{ uri: resourceUri, mimeType: 'text/html;profile=mcp-app', text: usersHtml, _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } }, 'openai/ui': { preferredDisplayMode: 'fullscreen', availableDisplayModes: ['fullscreen', 'inline'] } } }] };
  });
  mcp.registerTool('agentbase_users_list', { title: 'Actualizar administración de accesos', inputSchema: z.object({}), annotations: { readOnlyHint: true }, _meta: { ui: { visibility: ['app'] } } }, async () => output(read()));
  mcp.registerTool('agentbase_users_save', { title: 'Guardar identidad y permisos', description: 'Guarda permisos desde el panel. Requiere la revisión vigente para editar. Los tokens nuevos se devuelven solo a la UI, fuera del contexto del modelo.', inputSchema: z.object({ id: z.string().optional(), expectedRevision: z.string().optional(), name: z.string().min(2).max(64), identityType: IdentityTypeSchema, description: z.string().max(300).optional(), role: UserRoleSchema, permissions, enabled: z.boolean(), expiresAt: z.iso.datetime().nullable(), password: z.string().min(8).max(128).optional() }), annotations: { readOnlyHint: false, destructiveHint: false }, _meta: { ui: { visibility: ['app'] } } }, async ({ id, expectedRevision, name, ...input }) => {
    assertPermission(principal(), 'admin');
    // A root credential remains available independently of every managed identity.
    if (id) {
      if (!expectedRevision) throw new Error('Falta la revisión del registro.');
      const current = fresh(id, expectedRevision);
      if (current.id === principal().id && (!input.enabled || !input.permissions.actions.includes('admin') || !input.permissions.allowedBases.includes('*') || !input.permissions.allowedTables.includes('*') || input.permissions.tableRules.length || (input.expiresAt && Date.parse(input.expiresAt) <= Date.now()))) throw new Error('No puedes revocar tu propio acceso administrativo desde este panel. Usa otro administrador.');
      const user = auth.updateUser(id, input);
      return output({ saved: true, user: { ...user, revision: userRevision(user) } });
    }
    const created = auth.createUser({ ...input, name, expiresAt: input.expiresAt ?? undefined, createdBy: principal().name });
    return output({ saved: true, user: { ...created.user, revision: userRevision(created.user) }, credentialIssued: true }, { issuedToken: created.token });
  });
  mcp.registerTool('agentbase_users_action', { title: 'Gestionar acceso y credenciales', inputSchema: z.object({ id: z.string(), expectedRevision: z.string(), action: z.enum(['pause', 'resume', 'rotate_token', 'trash']) }), annotations: { readOnlyHint: false, destructiveHint: false }, _meta: { ui: { visibility: ['app'] } } }, async ({ id, expectedRevision, action }) => {
    const current = fresh(id, expectedRevision);
    if (current.id === principal().id && action !== 'resume') throw new Error('Usa otro administrador para revocar o rotar tu propio acceso.');
    if (action === 'trash') return output({ ...auth.deleteUser(id), recoverable: true });
    if (action === 'rotate_token') { const rotated = auth.rotateUserToken(id); return output({ rotated: true, user: { ...rotated.user, revision: userRevision(rotated.user) } }, { issuedToken: rotated.token }); }
    const user = auth.updateUser(id, { enabled: action === 'resume' });
    return output({ saved: true, user: { ...user, revision: userRevision(user) } });
  });
  mcp.registerTool('agentbase_users_check_access', { title: 'Comprobar permisos de una identidad', description: 'Evalúa sin modificar datos si una identidad activa puede realizar una acción sobre una tabla física. Solo administradores globales.', inputSchema: z.object({ user: z.string(), table: z.string(), action: PermissionActionSchema }), annotations: { readOnlyHint: true } }, async ({ user, table, action }) => {
    assertPermission(principal(), 'admin'); store.describeTable(table);
    const target = auth.getUserByNameOrId(user); if (!target) throw new Error('La identidad no existe.');
    const p = auth.getPrincipalById(target.id);
    return output({ user: target.name, table, action, active: Boolean(p), allowed: Boolean(p && canPerform(p, action, { physicalTable: table })) });
  });
}
