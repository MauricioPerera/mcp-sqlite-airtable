import { getTrash, protectDeletion } from '../db/trashStore.js';
import {
  createHash,
  pbkdf2,
  pbkdf2Sync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import type { SqlDriver } from '../db/sqlDriver.js';
import {
  buildPermissionsFromRole,
  IdentityTypeSchema,
  type IdentityType,
  USER_TOKEN_PREFIX,
  UserPermissionsSchema,
  UserRoleSchema,
  type AuthPrincipal,
  type UserPermissions,
  type UserPermissionsOverride,
  type UserRecord,
  type UserRole,
} from './authTypes.js';

interface RawUserRow extends Record<string, unknown> {
  id: string;
  name: string;
  description: string | null;
  token_hash: string;
  token_prefix: string;
  role: string;
  permissions_json: string;
  enabled: number;
  expires_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
  password_hash?: string | null;
  identity_type?: string;
}

export interface CreateUserInput {
  identityType?: IdentityType;
  name: string;
  description?: string;
  role: UserRole;
  permissions?: UserPermissionsOverride;
  expiresAt?: string;
  enabled?: boolean;
  createdBy?: string;
  password?: string;
}

export interface UpdateUserInput {
  identityType?: IdentityType;
  description?: string;
  role?: UserRole;
  permissions?: UserPermissionsOverride;
  enabled?: boolean;
  expiresAt?: string | null;
  password?: string | null;
}

const USER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{1,63}$/;
const PBKDF2_ITERATIONS = 100_000;
const PBKDF2_KEYLEN = 32;

export function hashUserToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function generateUserToken(): string {
  return `${USER_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
}

export function hashUserPassword(password: string): string {
  if (password.length < 8 || password.length > 128) {
    throw new Error('La contraseña debe tener entre 8 y 128 caracteres.');
  }
  const salt = randomBytes(16).toString('hex');
  const derived = pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, PBKDF2_KEYLEN, 'sha256').toString('hex');
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${salt}$${derived}`;
}

const DUMMY_PBKDF2_SALT = '00112233445566778899aabbccddeeff';

function parseStoredPbkdf2(
  storedHash: string,
): { iterations: number; salt: string; expectedBuf: Buffer } | null {
  const parts = storedHash.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2_sha256') {
    return null;
  }
  const iterations = Number(parts[1]);
  const salt = parts[2];
  const expectedHex = parts[3];
  if (
    !Number.isInteger(iterations) ||
    iterations < 10_000 ||
    !salt ||
    !/^[0-9a-f]+$/i.test(expectedHex)
  ) {
    return null;
  }
  return {
    iterations,
    salt,
    expectedBuf: Buffer.from(expectedHex, 'hex'),
  };
}

function pbkdf2Promise(
  password: string,
  salt: string,
  iterations: number,
  keylen: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    pbkdf2(password, salt, iterations, keylen, 'sha256', (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

export function verifyUserPassword(password: string, storedHash: string): boolean {
  const parsed = parseStoredPbkdf2(storedHash);
  if (!parsed) {
    return false;
  }
  const actualBuf = pbkdf2Sync(
    password,
    parsed.salt,
    parsed.iterations,
    parsed.expectedBuf.length,
    'sha256',
  );
  return timingSafeEqual(actualBuf, parsed.expectedBuf);
}

export async function verifyUserPasswordAsync(
  password: string,
  storedHash: string,
): Promise<boolean> {
  const parsed = parseStoredPbkdf2(storedHash);
  if (!parsed) {
    return false;
  }
  const actualBuf = await pbkdf2Promise(
    password,
    parsed.salt,
    parsed.iterations,
    parsed.expectedBuf.length,
  );
  return timingSafeEqual(actualBuf, parsed.expectedBuf);
}

export class AuthStore {
  constructor(private readonly driver: SqlDriver) {
    this.initSchema();
    protectDeletion(this, driver, 'deleteUser', 'user');
  }

  private initSchema(): void {
    this.driver.exec(`
      CREATE TABLE IF NOT EXISTS "_mcp_users" (
        "id" TEXT PRIMARY KEY,
        "name" TEXT NOT NULL UNIQUE,
        "description" TEXT,
        "token_hash" TEXT NOT NULL UNIQUE,
        "token_prefix" TEXT NOT NULL,
        "role" TEXT NOT NULL,
        "permissions_json" TEXT NOT NULL,
        "enabled" INTEGER NOT NULL DEFAULT 1,
        "expires_at" TEXT,
        "created_by" TEXT,
        "created_at" TEXT NOT NULL,
        "updated_at" TEXT NOT NULL,
        "last_used_at" TEXT,
        "password_hash" TEXT
      );
      CREATE INDEX IF NOT EXISTS "_idx_mcp_users_token_hash"
        ON "_mcp_users" ("token_hash");
    `);

    const cols = this.driver.all<{ name: string }>(`PRAGMA table_info("_mcp_users")`);
    this.driver.exec("CREATE TABLE IF NOT EXISTS _mcp_user_identity_types (user_id TEXT PRIMARY KEY, identity_type TEXT NOT NULL)");
    if (!cols.some((c) => c.name === 'password_hash')) {
      this.driver.exec(`ALTER TABLE "_mcp_users" ADD COLUMN "password_hash" TEXT;`);
    }
  }

  private parseRow(raw: RawUserRow): UserRecord {
    const role = UserRoleSchema.parse(raw.role);
    const parsedPerms = UserPermissionsSchema.parse(JSON.parse(raw.permissions_json));
    return {
      id: raw.id,
      identityType: IdentityTypeSchema.parse(this.driver.get<{identity_type:string}>('SELECT identity_type FROM _mcp_user_identity_types WHERE user_id=?', raw.id)?.identity_type ?? 'legacy'),
      name: raw.name,
      description: raw.description ?? undefined,
      tokenPrefix: raw.token_prefix,
      role,
      permissions: parsedPerms,
      enabled: Boolean(raw.enabled),
      expiresAt: raw.expires_at ?? undefined,
      createdBy: raw.created_by ?? undefined,
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
      lastUsedAt: raw.last_used_at ?? undefined,
      hasPassword: Boolean(raw.password_hash),
    };
  }

  private validateUserName(name: string): string {
    const trimmed = name.trim();
    if (!USER_NAME_RE.test(trimmed)) {
      throw new Error(
        `Nombre de usuario inválido "${name}". Usa 2-64 caracteres alfanuméricos o "._@-".`,
      );
    }
    return trimmed;
  }

  createUser(input: CreateUserInput): { user: UserRecord; token: string } {
    return this.driver.transaction(() => {
    const identityType = IdentityTypeSchema.parse(input.identityType ?? 'legacy');
    const safeName = this.validateUserName(input.name);
    const existing = this.getUserByNameOrId(safeName);
    if (existing) {
      throw new Error(`El usuario "${safeName}" ya existe.`);
    }

    if (input.expiresAt !== undefined) {
      const ts = Date.parse(input.expiresAt);
      if (Number.isNaN(ts)) {
        throw new Error(`Fecha expiresAt inválida: "${input.expiresAt}". Usa formato ISO 8601.`);
      }
    }

    const permissions = buildPermissionsFromRole(input.role, input.permissions);
    const passwordHash =
      input.password !== undefined ? hashUserPassword(input.password) : null;
    const token = generateUserToken();
    const tokenHash = hashUserToken(token);
    const tokenPrefix = token.slice(0, 14);
    const id = `usr_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = new Date().toISOString();

    this.driver.run(
      `INSERT INTO "_mcp_users"
       ("id", "name", "description", "token_hash", "token_prefix", "role", "permissions_json", "enabled", "expires_at", "created_by", "created_at", "updated_at", "password_hash")
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      safeName,
      input.description?.trim() || null,
      tokenHash,
      tokenPrefix,
      input.role,
      JSON.stringify(permissions),
      input.enabled === false ? 0 : 1,
      input.expiresAt ?? null,
      input.createdBy ?? null,
      now,
      now,
      passwordHash,
    );

    this.driver.run('INSERT INTO _mcp_user_identity_types VALUES (?,?)', id, identityType);
    const user = this.getUserByNameOrId(id)!;
    return { user, token };
    });
  }

  getUserByNameOrId(userRef: string): UserRecord | null {
    const raw = this.driver.get<RawUserRow>(
      `SELECT * FROM "_mcp_users" WHERE "id" = ? OR "name" = ? LIMIT 1`,
      userRef,
      userRef,
    );
    return raw ? this.parseRow(raw) : null;
  }

  listUsers(): UserRecord[] {
    const rows = this.driver.all<RawUserRow>(
      `SELECT * FROM "_mcp_users" ORDER BY "created_at" ASC`,
    );
    return rows.map((r) => this.parseRow(r));
  }

  updateUser(userRef: string, updates: UpdateUserInput): UserRecord {
    return this.driver.transaction(() => {
    const current = this.getUserByNameOrId(userRef);
    if (!current) {
      throw new Error(`El usuario "${userRef}" no existe.`);
    }

    if (updates.expiresAt !== undefined && updates.expiresAt !== null) {
      if (Number.isNaN(Date.parse(updates.expiresAt))) {
        throw new Error(`Fecha expiresAt inválida: "${updates.expiresAt}".`);
      }
    }

    const identityType = IdentityTypeSchema.parse(updates.identityType ?? current.identityType);
    const nextRole = updates.role ?? current.role;
    const nextPermissions: UserPermissions = updates.permissions
      ? buildPermissionsFromRole(nextRole, {
          actions: updates.permissions.actions ?? (updates.role ? undefined : current.permissions.actions),
          allowedBases: updates.permissions.allowedBases ?? current.permissions.allowedBases,
          allowedTables: updates.permissions.allowedTables ?? current.permissions.allowedTables,
          tableRules: updates.permissions.tableRules ?? current.permissions.tableRules,
          allowRawSql: updates.permissions.allowRawSql ?? (updates.role ? undefined : current.permissions.allowRawSql),
        })
      : updates.role && updates.role !== current.role
        ? buildPermissionsFromRole(nextRole, {
            allowedBases: current.permissions.allowedBases,
            allowedTables: current.permissions.allowedTables,
            tableRules: current.permissions.tableRules,
          })
        : current.permissions;

    const nextEnabled = updates.enabled ?? current.enabled;
    const nextExpiresAt =
      updates.expiresAt === undefined ? current.expiresAt ?? null : updates.expiresAt;
    const nextDescription =
      updates.description === undefined ? current.description ?? null : updates.description.trim() || null;
    const now = new Date().toISOString();

    if (updates.password !== undefined) {
      const nextPasswordHash =
        updates.password === null ? null : hashUserPassword(updates.password);
      this.driver.run(
        `UPDATE "_mcp_users"
         SET "description" = ?, "role" = ?, "permissions_json" = ?, "enabled" = ?, "expires_at" = ?, "password_hash" = ?, "updated_at" = ?
         WHERE "id" = ?`,
        nextDescription,
        nextRole,
        JSON.stringify(nextPermissions),
        nextEnabled ? 1 : 0,
        nextExpiresAt,
        nextPasswordHash,
        now,
        current.id,
      );
    } else {
      this.driver.run(
        `UPDATE "_mcp_users"
         SET "description" = ?, "role" = ?, "permissions_json" = ?, "enabled" = ?, "expires_at" = ?, "updated_at" = ?
         WHERE "id" = ?`,
        nextDescription,
        nextRole,
        JSON.stringify(nextPermissions),
        nextEnabled ? 1 : 0,
        nextExpiresAt,
        now,
        current.id,
      );
    }

    this.driver.run('INSERT INTO _mcp_user_identity_types VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET identity_type=excluded.identity_type', current.id, identityType);

    if (
      updates.password !== undefined ||
      updates.enabled === false ||
      updates.role !== undefined ||
      updates.permissions !== undefined
    ) {
      this.revokeUiSessionsForUser(current.id);
    }

    return this.getUserByNameOrId(current.id)!;
    });
  }

  private revokeUiSessionsForUser(userId: string): void {
    const uiExists = this.driver.get<{ name: string }>(
      `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = '_mcp_ui_sessions'`,
    );
    if (uiExists) {
      this.driver.run(`DELETE FROM "_mcp_ui_sessions" WHERE "user_id" = ?`, userId);
    }
    const oauthTokensExists = this.driver.get<{ name: string }>(
      `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = '_mcp_oauth_tokens'`,
    );
    if (oauthTokensExists) {
      this.driver.run(`DELETE FROM "_mcp_oauth_tokens" WHERE "user_id" = ?`, userId);
    }
    const oauthCodesExists = this.driver.get<{ name: string }>(
      `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = '_mcp_oauth_codes'`,
    );
    if (oauthCodesExists) {
      this.driver.run(`DELETE FROM "_mcp_oauth_codes" WHERE "user_id" = ?`, userId);
    }
  }

  rotateUserToken(userRef: string): { user: UserRecord; token: string } {
    const current = this.getUserByNameOrId(userRef);
    if (!current) {
      throw new Error(`El usuario "${userRef}" no existe.`);
    }

    const token = generateUserToken();
    const tokenHash = hashUserToken(token);
    const tokenPrefix = token.slice(0, 14);
    const now = new Date().toISOString();

    this.driver.run(
      `UPDATE "_mcp_users"
       SET "token_hash" = ?, "token_prefix" = ?, "updated_at" = ?
       WHERE "id" = ?`,
      tokenHash,
      tokenPrefix,
      now,
      current.id,
    );
    this.revokeUiSessionsForUser(current.id);

    return {
      user: this.getUserByNameOrId(current.id)!,
      token,
    };
  }

  deleteUser(userRef: string): { deleted: boolean; id?: string; name?: string } {
    const current = this.getUserByNameOrId(userRef);
    if (!current) {
      return { deleted: false };
    }
    this.revokeUiSessionsForUser(current.id);
    this.driver.run('DELETE FROM _mcp_user_identity_types WHERE user_id=?', current.id);
    const info = this.driver.run(`DELETE FROM "_mcp_users" WHERE "id" = ?`, current.id);
    return {
      deleted: info.changes > 0,
      id: current.id,
      name: current.name,
    };
  }

  private rowToActivePrincipal(raw: RawUserRow | undefined, touchLastUsed: boolean): AuthPrincipal | null {
    if (!raw || raw.enabled !== 1) {
      return null;
    }

    if (raw.expires_at) {
      const expiresMs = Date.parse(raw.expires_at);
      if (!Number.isNaN(expiresMs) && expiresMs <= Date.now()) {
        return null;
      }
    }

    const user = this.parseRow(raw);
    if (touchLastUsed) {
      const now = new Date().toISOString();
      try {
        this.driver.run(
          `UPDATE "_mcp_users" SET "last_used_at" = ? WHERE "id" = ?`,
          now,
          user.id,
        );
      } catch {
        // Non-fatal metadata timestamp update
      }
    }

    return {
      id: user.id,
      name: user.name,
      role: user.role,
      isRootAdmin: false,
      permissions: user.permissions,
    };
  }

  getPrincipalById(userId: string): AuthPrincipal | null {
    const raw = this.driver.get<RawUserRow>(
      `SELECT * FROM "_mcp_users" WHERE "id" = ? LIMIT 1`,
      userId,
    );
    return this.rowToActivePrincipal(raw, false);
  }

  authenticatePassword(username: string, password: string): AuthPrincipal | null {
    const trimmed = username.trim();
    if (!trimmed || !password) return null;
    const raw = this.driver.get<RawUserRow>(
      `SELECT * FROM "_mcp_users" WHERE "name" = ? LIMIT 1`,
      trimmed,
    );
    if (!raw?.password_hash) {
      // Equalize PBKDF2 work when account or password hash is missing
      pbkdf2Sync(password, DUMMY_PBKDF2_SALT, PBKDF2_ITERATIONS, PBKDF2_KEYLEN, 'sha256');
      return null;
    }
    if (!verifyUserPassword(password, raw.password_hash)) {
      return null;
    }
    return this.rowToActivePrincipal(raw, true);
  }

  async authenticatePasswordAsync(
    username: string,
    password: string,
  ): Promise<AuthPrincipal | null> {
    const trimmed = username.trim();
    if (!trimmed || !password) return null;
    const raw = this.driver.get<RawUserRow>(
      `SELECT * FROM "_mcp_users" WHERE "name" = ? LIMIT 1`,
      trimmed,
    );
    if (!raw?.password_hash) {
      await pbkdf2Promise(password, DUMMY_PBKDF2_SALT, PBKDF2_ITERATIONS, PBKDF2_KEYLEN);
      return null;
    }
    if (!(await verifyUserPasswordAsync(password, raw.password_hash))) {
      return null;
    }
    // Password verification yields: reset/revocation must win over an in-flight login.
    const fresh = this.driver.get<RawUserRow>('SELECT * FROM "_mcp_users" WHERE "id" = ? LIMIT 1', raw.id);
    if (!fresh || fresh.password_hash !== raw.password_hash || fresh.token_hash !== raw.token_hash) return null;
    return this.rowToActivePrincipal(fresh, true);
  }

  authenticateToken(rawToken: string): AuthPrincipal | null {
    const trimmed = rawToken.trim();
    if (!trimmed) return null;
    const tokenHash = hashUserToken(trimmed);
    const raw = this.driver.get<RawUserRow>(
      `SELECT * FROM "_mcp_users" WHERE "token_hash" = ? LIMIT 1`,
      tokenHash,
    );
    return this.rowToActivePrincipal(raw, true);
  }
}
