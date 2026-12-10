import { getTrash, protectDeletion } from '../db/trashStore.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { SqlDriver, SqlParam } from '../db/sqlDriver.js';
import type { UserRole } from '../auth/authTypes.js';
import {
  UI_PAGE_SLUG_RE,
  UiAccessModeSchema,
  UiPageTypeSchema,
  UiThemeSchema,
  type CreateUiFormInput,
  type CreateUiPageInput,
  type UiFormFieldConfig,
  type UiPageRecord,
  type UpdateUiPageInput,
} from './uiTypes.js';

interface RawUiPageRow extends Record<string, unknown> {
  id: string;
  slug: string;
  type: string;
  title: string;
  base_id: string;
  table_slug: string;
  access_mode: string;
  enabled: number;
  config_json: string;
  created_at: string;
  updated_at: string;
}

interface StoredPageConfig {
  description?: string;
  viewId?: string;
  fields?: UiFormFieldConfig[];
  hiddenDefaults?: Record<string, unknown>;
  visibleFields?: string[];
  groupBy?: string;
  forcedFilters?: UiPageRecord['forcedFilters'];
  sorts?: UiPageRecord['sorts'];
  allowedUsers?: string[];
  allowedRoles?: UserRole[];
  allowCreate?: boolean;
  allowUpdate?: boolean;
  allowDelete?: boolean;
  liveSse?: boolean;
  honeypot?: boolean;
  submitLabel?: string;
  successMessage?: string;
  redirectUrl?: string;
  pageSize?: number;
  theme?: UiPageRecord['theme'];
}

export class UiStore {
  constructor(private readonly driver: SqlDriver) {
    this.initSchema();
    protectDeletion(this, driver, 'deletePage', 'page');
  }

  private initSchema(): void {
    this.driver.exec(`
      CREATE TABLE IF NOT EXISTS "_mcp_ui_pages" (
        "id" TEXT PRIMARY KEY,
        "slug" TEXT NOT NULL UNIQUE,
        "type" TEXT NOT NULL,
        "title" TEXT NOT NULL,
        "base_id" TEXT NOT NULL,
        "table_slug" TEXT NOT NULL,
        "access_mode" TEXT NOT NULL,
        "enabled" INTEGER NOT NULL DEFAULT 1,
        "config_json" TEXT NOT NULL,
        "created_at" TEXT NOT NULL,
        "updated_at" TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS "_idx_mcp_ui_pages_slug"
        ON "_mcp_ui_pages" ("slug");
      CREATE TABLE IF NOT EXISTS "_mcp_ui_meta" (
        "key" TEXT PRIMARY KEY,
        "value" TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS "_mcp_ui_sessions" (
        "token_hash" TEXT PRIMARY KEY,
        "principal_type" TEXT NOT NULL,
        "user_id" TEXT,
        "expires_at" TEXT NOT NULL,
        "created_at" TEXT NOT NULL,
        "secret_fp" TEXT
      );
      CREATE INDEX IF NOT EXISTS "_idx_mcp_ui_sessions_expires"
        ON "_mcp_ui_sessions" ("expires_at");
    `);

    const cols = this.driver.all<{ name: string }>(`PRAGMA table_info("_mcp_ui_sessions")`);
    if (!cols.some((c) => c.name === 'secret_fp')) {
      this.driver.exec(`ALTER TABLE "_mcp_ui_sessions" ADD COLUMN "secret_fp" TEXT`);
    }
  }

  createSession(opts: {
    principalType: 'root' | 'user';
    userId?: string;
    ttlSeconds?: number;
    secretFp?: string;
  }): { sessionToken: string; expiresAt: string } {
    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(rawToken, 'utf8').digest('hex');
    const nowMs = Date.now();
    const ttlMs = Math.max(60, opts.ttlSeconds ?? 86_400) * 1000;
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMs).toISOString();

    this.driver.run(`DELETE FROM "_mcp_ui_sessions" WHERE "expires_at" <= ?`, createdAt);
    this.driver.run(
      `INSERT INTO "_mcp_ui_sessions" ("token_hash", "principal_type", "user_id", "expires_at", "created_at", "secret_fp")
       VALUES (?, ?, ?, ?, ?, ?)`,
      tokenHash,
      opts.principalType,
      opts.userId ?? null,
      expiresAt,
      createdAt,
      opts.secretFp ?? null,
    );
    return { sessionToken: rawToken, expiresAt };
  }

  resolveSession(rawToken: string): {
    principalType: 'root' | 'user';
    userId?: string;
    expiresAt: string;
    secretFp?: string;
  } | null {
    const trimmed = rawToken.trim();
    if (!trimmed) return null;
    const tokenHash = createHash('sha256').update(trimmed, 'utf8').digest('hex');
    const row = this.driver.get<{
      token_hash: string;
      principal_type: string;
      user_id: string | null;
      expires_at: string;
      secret_fp?: string | null;
    }>(`SELECT * FROM "_mcp_ui_sessions" WHERE "token_hash" = ? LIMIT 1`, tokenHash);
    if (!row) return null;

    const expMs = Date.parse(row.expires_at);
    if (Number.isNaN(expMs) || expMs <= Date.now()) {
      this.driver.run(`DELETE FROM "_mcp_ui_sessions" WHERE "token_hash" = ?`, tokenHash);
      return null;
    }

    return {
      principalType: row.principal_type === 'root' ? 'root' : 'user',
      userId: row.user_id ?? undefined,
      expiresAt: row.expires_at,
      secretFp: row.secret_fp ?? undefined,
    };
  }

  deleteSession(rawToken: string): void {
    const trimmed = rawToken.trim();
    if (!trimmed) return;
    const tokenHash = createHash('sha256').update(trimmed, 'utf8').digest('hex');
    this.driver.run(`DELETE FROM "_mcp_ui_sessions" WHERE "token_hash" = ?`, tokenHash);
  }

  deleteSessionsForUser(userId: string): void {
    this.driver.run(`DELETE FROM "_mcp_ui_sessions" WHERE "user_id" = ?`, userId);
  }

  getCsrfSecret(): string {
    const existing = this.driver.get<{ value: string }>(
      `SELECT "value" FROM "_mcp_ui_meta" WHERE "key" = ?`,
      'csrf_secret',
    );
    if (existing?.value) {
      return existing.value;
    }
    const generated = randomBytes(32).toString('hex');
    this.driver.run(
      `INSERT OR IGNORE INTO "_mcp_ui_meta" ("key", "value") VALUES (?, ?)`,
      'csrf_secret',
      generated,
    );
    const reread = this.driver.get<{ value: string }>(
      `SELECT "value" FROM "_mcp_ui_meta" WHERE "key" = ?`,
      'csrf_secret',
    );
    return reread?.value ?? generated;
  }

  private parseRow(raw: RawUiPageRow): UiPageRecord {
    const type = UiPageTypeSchema.parse(raw.type);
    const accessMode = UiAccessModeSchema.parse(raw.access_mode);
    const cfg = JSON.parse(raw.config_json) as StoredPageConfig;
    const theme = UiThemeSchema.parse(cfg.theme ?? {});
    return {
      id: raw.id,
      slug: raw.slug,
      type,
      title: raw.title,
      description: cfg.description,
      baseId: raw.base_id,
      tableSlug: raw.table_slug,
      viewId: cfg.viewId,
      accessMode,
      allowedUsers: cfg.allowedUsers ?? [],
      allowedRoles: cfg.allowedRoles ?? [],
      enabled: Boolean(raw.enabled),
      fields: cfg.fields,
      hiddenDefaults: cfg.hiddenDefaults,
      visibleFields: cfg.visibleFields,
      groupBy: cfg.groupBy,
      forcedFilters: cfg.forcedFilters ?? [],
      sorts: cfg.sorts ?? [],
      allowCreate: Boolean(cfg.allowCreate),
      allowUpdate: Boolean(cfg.allowUpdate),
      allowDelete: Boolean(cfg.allowDelete),
      liveSse: cfg.liveSse ?? true,
      honeypot: cfg.honeypot ?? true,
      submitLabel: cfg.submitLabel ?? 'Enviar',
      successMessage: cfg.successMessage ?? 'Registro guardado correctamente.',
      redirectUrl: cfg.redirectUrl,
      pageSize: cfg.pageSize ?? 25,
      theme,
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
    };
  }

  private assertValidSlug(slug: string): void {
    if (!UI_PAGE_SLUG_RE.test(slug)) {
      throw new Error(`Slug inválido "${slug}".`);
    }
    const reserved = new Set(['api', 'mcp', 'health', 'static', 'assets', '_login', '_logout']);
    if (reserved.has(slug)) {
      throw new Error(`El slug "${slug}" está reservado.`);
    }
  }

  private persistInsert(page: UiPageRecord): UiPageRecord {
    const cfg: StoredPageConfig = {
      description: page.description,
      viewId: page.viewId,
      fields: page.fields,
      hiddenDefaults: page.hiddenDefaults,
      visibleFields: page.visibleFields,
      groupBy: page.groupBy,
      forcedFilters: page.forcedFilters,
      sorts: page.sorts,
      allowedUsers: page.allowedUsers,
      allowedRoles: page.allowedRoles,
      allowCreate: page.allowCreate,
      allowUpdate: page.allowUpdate,
      allowDelete: page.allowDelete,
      liveSse: page.liveSse,
      honeypot: page.honeypot,
      submitLabel: page.submitLabel,
      successMessage: page.successMessage,
      redirectUrl: page.redirectUrl,
      pageSize: page.pageSize,
      theme: page.theme,
    };

    try {
      this.driver.run(
        `INSERT INTO "_mcp_ui_pages"
         ("id", "slug", "type", "title", "base_id", "table_slug", "access_mode", "enabled", "config_json", "created_at", "updated_at")
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        page.id,
        page.slug,
        page.type,
        page.title,
        page.baseId,
        page.tableSlug,
        page.accessMode,
        page.enabled ? 1 : 0,
        JSON.stringify(cfg),
        page.createdAt,
        page.updatedAt,
      );
    } catch (err) {
      if (err instanceof Error && /unique/i.test(err.message)) {
        throw new Error(`Ya existe una vista o formulario con el slug "${page.slug}".`);
      }
      throw err;
    }

    return page;
  }

  private assertAccessListConsistency(
    accessMode: UiPageRecord['accessMode'],
    allowedUsers: string[],
    allowedRoles: UserRole[],
  ): void {
    if (accessMode !== 'authenticated' && (allowedUsers.length > 0 || allowedRoles.length > 0)) {
      throw new Error(
        'allowedUsers y allowedRoles solo aplican cuando accessMode="authenticated". En modos públicos generarían confusión de seguridad.',
      );
    }
  }

  createForm(input: CreateUiFormInput): UiPageRecord {
    this.assertValidSlug(input.slug);
    const allowedUsers = input.allowedUsers ?? [];
    const allowedRoles = input.allowedRoles ?? [];
    this.assertAccessListConsistency(input.accessMode, allowedUsers, allowedRoles);
    const now = new Date().toISOString();
    const record: UiPageRecord = {
      id: `ui_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      slug: input.slug,
      type: 'form',
      title: input.title,
      description: input.description,
      baseId: input.baseId,
      tableSlug: input.table,
      accessMode: input.accessMode,
      allowedUsers,
      allowedRoles,
      enabled: input.enabled ?? true,
      fields: input.fields,
      hiddenDefaults: input.hiddenDefaults ?? {},
      forcedFilters: [],
      sorts: [],
      allowCreate: true,
      allowUpdate: false,
      allowDelete: false,
      liveSse: false,
      honeypot: input.honeypot ?? true,
      submitLabel: input.submitLabel ?? 'Enviar',
      successMessage: input.successMessage ?? 'Registro guardado correctamente.',
      redirectUrl: input.redirectUrl,
      pageSize: 25,
      theme: UiThemeSchema.parse(input.theme ?? {}),
      createdAt: now,
      updatedAt: now,
    };
    return this.persistInsert(record);
  }

  createPage(input: CreateUiPageInput): UiPageRecord {
    this.assertValidSlug(input.slug);
    const allowedUsers = input.allowedUsers ?? [];
    const allowedRoles = input.allowedRoles ?? [];
    this.assertAccessListConsistency(input.accessMode, allowedUsers, allowedRoles);
    const now = new Date().toISOString();
    const record: UiPageRecord = {
      id: `ui_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      slug: input.slug,
      type: input.type,
      title: input.title,
      description: input.description,
      baseId: input.baseId,
      tableSlug: input.table,
      viewId: input.viewId,
      accessMode: input.accessMode,
      allowedUsers,
      allowedRoles,
      enabled: input.enabled ?? true,
      visibleFields: input.visibleFields,
      groupBy: input.groupBy,
      forcedFilters: input.forcedFilters ?? [],
      sorts: input.sorts ?? [],
      allowCreate: input.accessMode === 'authenticated' ? Boolean(input.allowCreate) : false,
      allowUpdate: input.accessMode === 'authenticated' ? Boolean(input.allowUpdate) : false,
      allowDelete: input.accessMode === 'authenticated' ? Boolean(input.allowDelete) : false,
      liveSse: input.liveSse ?? true,
      honeypot: false,
      submitLabel: 'Enviar',
      successMessage: 'Registro guardado correctamente.',
      pageSize: input.pageSize ?? 25,
      theme: UiThemeSchema.parse(input.theme ?? {}),
      createdAt: now,
      updatedAt: now,
    };
    return this.persistInsert(record);
  }

  getPageBySlug(slug: string): UiPageRecord | null {
    const row = this.driver.get<RawUiPageRow>(
      `SELECT * FROM "_mcp_ui_pages" WHERE "slug" = ?`,
      slug,
    );
    return row ? this.parseRow(row) : null;
  }

  getPageById(id: string): UiPageRecord | null {
    const row = this.driver.get<RawUiPageRow>(
      `SELECT * FROM "_mcp_ui_pages" WHERE "id" = ?`,
      id,
    );
    return row ? this.parseRow(row) : null;
  }

  resolvePage(idOrSlug: string): UiPageRecord | null {
    const row = this.driver.get<RawUiPageRow>(
      `SELECT * FROM "_mcp_ui_pages" WHERE "slug" = ? OR "id" = ? LIMIT 1`,
      idOrSlug,
      idOrSlug,
    );
    return row ? this.parseRow(row) : null;
  }

  listPages(filters?: { baseId?: string; tableSlug?: string; type?: string }): UiPageRecord[] {
    const clauses: string[] = [];
    const params: SqlParam[] = [];
    if (filters?.baseId) {
      clauses.push('"base_id" = ?');
      params.push(filters.baseId);
    }
    if (filters?.tableSlug) {
      clauses.push('"table_slug" = ?');
      params.push(filters.tableSlug);
    }
    if (filters?.type) {
      clauses.push('"type" = ?');
      params.push(filters.type);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.driver.all<RawUiPageRow>(
      `SELECT * FROM "_mcp_ui_pages" ${where} ORDER BY "created_at" DESC`,
      ...params,
    );
    return rows.map((row) => this.parseRow(row));
  }

  updatePage(idOrSlug: string, patch: UpdateUiPageInput): UiPageRecord {
    const current = this.resolvePage(idOrSlug);
    if (!current) {
      throw new Error(`La página UI "${idOrSlug}" no existe.`);
    }

    const nextAccessMode = patch.accessMode ?? current.accessMode;
    if (current.type === 'form' && nextAccessMode === 'public_read') {
      throw new Error('Un formulario no puede usar accessMode="public_read"; usa "public_submit" o "authenticated".');
    }
    if (current.type !== 'form' && nextAccessMode === 'public_submit') {
      throw new Error('Solo los formularios admiten accessMode="public_submit"; usa "public_read" o "authenticated".');
    }

    const nextAllowCreate = patch.allowCreate ?? current.allowCreate;
    const nextAllowUpdate = patch.allowUpdate ?? current.allowUpdate;
    const nextAllowDelete = patch.allowDelete ?? current.allowDelete;
    if (
      current.type !== 'form' &&
      nextAccessMode === 'public_read' &&
      (nextAllowCreate || nextAllowUpdate || nextAllowDelete)
    ) {
      throw new Error(
        'Las vistas con accessMode="public_read" son de solo lectura; desactiva allowCreate/allowUpdate/allowDelete o cambia a accessMode="authenticated".',
      );
    }

    const nextAllowedUsers = patch.allowedUsers ?? current.allowedUsers;
    const nextAllowedRoles = patch.allowedRoles ?? current.allowedRoles;
    this.assertAccessListConsistency(nextAccessMode, nextAllowedUsers, nextAllowedRoles);

    const updated: UiPageRecord = {
      ...current,
      title: patch.title ?? current.title,
      description: patch.description === null ? undefined : (patch.description ?? current.description),
      fields: patch.fields ?? current.fields,
      hiddenDefaults: patch.hiddenDefaults ?? current.hiddenDefaults,
      viewId: patch.viewId === null ? undefined : (patch.viewId ?? current.viewId),
      visibleFields:
        patch.visibleFields === null ? undefined : (patch.visibleFields ?? current.visibleFields),
      groupBy: patch.groupBy === null ? undefined : (patch.groupBy ?? current.groupBy),
      forcedFilters: patch.forcedFilters ?? current.forcedFilters,
      sorts: patch.sorts ?? current.sorts,
      accessMode: nextAccessMode,
      allowedUsers: nextAllowedUsers,
      allowedRoles: nextAllowedRoles,
      allowCreate: current.type === 'form' ? true : nextAllowCreate,
      allowUpdate: current.type === 'form' ? false : nextAllowUpdate,
      allowDelete: current.type === 'form' ? false : nextAllowDelete,
      liveSse: patch.liveSse ?? current.liveSse,
      honeypot: patch.honeypot ?? current.honeypot,
      submitLabel: patch.submitLabel ?? current.submitLabel,
      successMessage: patch.successMessage ?? current.successMessage,
      redirectUrl:
        patch.redirectUrl === null ? undefined : (patch.redirectUrl ?? current.redirectUrl),
      pageSize: patch.pageSize ?? current.pageSize,
      theme: patch.theme ?? current.theme,
      enabled: patch.enabled ?? current.enabled,
      updatedAt: new Date().toISOString(),
    };

    const cfg: StoredPageConfig = {
      description: updated.description,
      viewId: updated.viewId,
      fields: updated.fields,
      hiddenDefaults: updated.hiddenDefaults,
      visibleFields: updated.visibleFields,
      groupBy: updated.groupBy,
      forcedFilters: updated.forcedFilters,
      sorts: updated.sorts,
      allowedUsers: updated.allowedUsers,
      allowedRoles: updated.allowedRoles,
      allowCreate: updated.allowCreate,
      allowUpdate: updated.allowUpdate,
      allowDelete: updated.allowDelete,
      liveSse: updated.liveSse,
      honeypot: updated.honeypot,
      submitLabel: updated.submitLabel,
      successMessage: updated.successMessage,
      redirectUrl: updated.redirectUrl,
      pageSize: updated.pageSize,
      theme: updated.theme,
    };

    this.driver.run(
      `UPDATE "_mcp_ui_pages"
       SET "title" = ?, "access_mode" = ?, "enabled" = ?, "config_json" = ?, "updated_at" = ?
       WHERE "id" = ?`,
      updated.title,
      updated.accessMode,
      updated.enabled ? 1 : 0,
      JSON.stringify(cfg),
      updated.updatedAt,
      updated.id,
    );

    return updated;
  }

  deletePage(idOrSlug: string): { deleted: boolean; id?: string; slug?: string } {
    const current = this.resolvePage(idOrSlug);
    if (!current) {
      return { deleted: false };
    }
    this.driver.run(`DELETE FROM "_mcp_ui_pages" WHERE "id" = ?`, current.id);
    return { deleted: true, id: current.id, slug: current.slug };
  }
}
