import * as z from 'zod/v4';
import type { McpServer } from '@modelcontextprotocol/server';
import {
  assertPermission,
  PermissionActionSchema,
  TableRuleSchema,
  UserRoleSchema,
  type AuthPrincipal,
} from '../auth/authTypes.js';
import type { AuthStore } from '../auth/authStore.js';

function jsonResult<T extends Record<string, unknown>>(output: T) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(output, null, 2),
      },
    ],
    structuredContent: output,
  };
}

export function attachAuthTools(
  mcp: McpServer,
  authStore: AuthStore | undefined,
  getPrincipal: () => AuthPrincipal,
): void {
  mcp.registerTool(
    'auth_whoami',
    {
      title: 'Identidad y Permisos Actuales',
      description:
        'Devuelve el usuario autenticado actual, su rol, sus permisos efectivos y el ID de su conexión OAuth, si existe.',
      inputSchema: z.object({}),
      outputSchema: z.object({
        principal: z.object({
          id: z.string(),
          deviceId: z.uuid().optional(),
          name: z.string(),
          role: UserRoleSchema,
          isRootAdmin: z.boolean(),
          permissions: z.object({
            actions: z.array(PermissionActionSchema),
            allowedBases: z.array(z.string()),
            allowedTables: z.array(z.string()),
            tableRules: z.array(TableRuleSchema),
            allowRawSql: z.boolean(),
          }),
        }),
      }),
    },
    async () => {
      const p = getPrincipal();
      return jsonResult({
        principal: {
          id: p.id,
          ...(p.deviceId ? { deviceId: p.deviceId } : {}),
          name: p.name,
          role: p.role,
          isRootAdmin: p.isRootAdmin,
          permissions: p.permissions,
        },
      });
    },
  );

  const requireStore = (): AuthStore => {
    if (!authStore) {
      throw new Error('AuthStore no está configurado en este servidor.');
    }
    return authStore;
  };

  mcp.registerTool(
    'auth_create_user',
    {
      title: 'Crear Usuario y Token de Agente',
      description:
        'Crea un usuario con rol y permisos granulares (solo lectura, por tabla, por base o reglas custom) y devuelve su Bearer token único.',
      inputSchema: z.object({
        name: z.string().min(2).max(64),
        description: z.string().max(300).optional(),
        role: UserRoleSchema.default('read_only'),
        permissions: z
          .object({
            actions: z.array(PermissionActionSchema).optional(),
            allowedBases: z.array(z.string().min(1)).optional(),
            allowedTables: z.array(z.string().min(1)).optional(),
            tableRules: z.array(TableRuleSchema).optional(),
            allowRawSql: z.boolean().optional(),
          })
          .optional(),
        expiresAt: z.string().optional(),
        enabled: z.boolean().optional().default(true),
        password: z.string().min(8).max(128).optional(),
      }),
      outputSchema: z.object({
        user: z.record(z.string(), z.unknown()),
        token: z.string(),
        warning: z.string(),
      }),
    },
    async (input) => {
      const p = getPrincipal();
      assertPermission(p, 'admin');
      const created = requireStore().createUser({
        name: input.name,
        description: input.description,
        role: input.role,
        permissions: input.permissions,
        expiresAt: input.expiresAt,
        enabled: input.enabled,
        password: input.password,
        createdBy: p.name,
      });
      return jsonResult({
        user: created.user as unknown as Record<string, unknown>,
        token: created.token,
        warning:
          'Guarda este Bearer token ahora; solo se almacena su hash SHA-256 y no podrá recuperarse luego (puedes rotarlo con auth_rotate_user_token).',
      });
    },
  );

  mcp.registerTool(
    'auth_list_users',
    {
      title: 'Listar Usuarios y Permisos',
      description:
        'Lista todos los usuarios configurados en el workspace (sin exponer secretos, solo prefijos).',
      inputSchema: z.object({}),
      outputSchema: z.object({
        users: z.array(z.record(z.string(), z.unknown())),
      }),
    },
    async () => {
      assertPermission(getPrincipal(), 'admin');
      const users = requireStore().listUsers();
      return jsonResult({
        users: users as unknown as Record<string, unknown>[],
      });
    },
  );

  mcp.registerTool(
    'auth_update_user',
    {
      title: 'Actualizar Permisos o Estado de Usuario',
      description:
        'Modifica el rol, tablas permitidas, reglas por tabla, habilitación o expiración de un usuario.',
      inputSchema: z.object({
        user: z.string().min(1),
        description: z.string().max(300).optional(),
        role: UserRoleSchema.optional(),
        permissions: z
          .object({
            actions: z.array(PermissionActionSchema).optional(),
            allowedBases: z.array(z.string().min(1)).optional(),
            allowedTables: z.array(z.string().min(1)).optional(),
            tableRules: z.array(TableRuleSchema).optional(),
            allowRawSql: z.boolean().optional(),
          })
          .optional(),
        enabled: z.boolean().optional(),
        expiresAt: z.string().nullable().optional(),
        password: z.string().min(8).max(128).nullable().optional(),
      }),
      outputSchema: z.object({
        user: z.record(z.string(), z.unknown()),
      }),
    },
    async ({ user, ...updates }) => {
      assertPermission(getPrincipal(), 'admin');
      const updated = requireStore().updateUser(user, updates);
      return jsonResult({
        user: updated as unknown as Record<string, unknown>,
      });
    },
  );

  mcp.registerTool(
    'auth_rotate_user_token',
    {
      title: 'Rotar Token de Usuario',
      description:
        'Genera un nuevo Bearer token para el usuario e invalida inmediatamente el anterior.',
      inputSchema: z.object({
        user: z.string().min(1),
      }),
      outputSchema: z.object({
        user: z.record(z.string(), z.unknown()),
        token: z.string(),
      }),
    },
    async ({ user }) => {
      assertPermission(getPrincipal(), 'admin');
      const rotated = requireStore().rotateUserToken(user);
      return jsonResult({
        user: rotated.user as unknown as Record<string, unknown>,
        token: rotated.token,
      });
    },
  );

  mcp.registerTool(
    'auth_delete_user',
    {
      title: 'Eliminar Usuario',
      description: 'Revoca permanentemente el acceso y elimina el usuario por id o nombre.',
      inputSchema: z.object({
        user: z.string().min(1),
      }),
      outputSchema: z.object({
        deleted: z.boolean(),
        id: z.string().optional(),
        name: z.string().optional(),
      }),
    },
    async ({ user }) => {
      assertPermission(getPrincipal(), 'admin');
      return jsonResult(requireStore().deleteUser(user));
    },
  );
}
