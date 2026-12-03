import * as z from 'zod/v4';
import { FilterConditionSchema, OrderBySchema } from '../types.js';
import type { FilterCondition, OrderBy } from '../types.js';
import type { AirtableEngine } from '../airtable/airtableEngine.js';
import type { SqliteStoreCore } from '../db/sqliteStoreCore.js';
import type { EventHub } from '../events/eventHub.js';
import type { AuthStore } from '../auth/authStore.js';
import {
  UserRoleSchema,
  type AuthPrincipal,
  type UserRole,
} from '../auth/authTypes.js';
import type { UiStore } from './uiStore.js';

export const UI_PAGE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const UI_ACCENT_RE = /^#[0-9a-fA-F]{6}$/;
export const UI_SAFE_REDIRECT_RE = /^(?:\/(?![\/\\])|https?:\/\/)/i;

export const UiPageTypeSchema = z.enum(['form', 'table', 'kanban', 'list']);
export type UiPageType = z.infer<typeof UiPageTypeSchema>;

export const UiAccessModeSchema = z.enum(['public_read', 'public_submit', 'authenticated']);
export type UiAccessMode = z.infer<typeof UiAccessModeSchema>;

export const UiFormFieldConfigObjectSchema = z.object({
  name: z.string().trim().min(1),
  label: z.string().trim().min(1).max(120).optional(),
  placeholder: z.string().max(240).optional(),
  helpText: z.string().max(300).optional(),
  required: z.boolean().optional(),
  defaultValue: z.unknown().optional(),
});

export const UiFormFieldInputSchema = z.union([
  z
    .string()
    .trim()
    .min(1)
    .transform((name) => ({ name })),
  UiFormFieldConfigObjectSchema,
]);

export type UiFormFieldConfig = z.infer<typeof UiFormFieldConfigObjectSchema>;

export const UiThemeSchema = z
  .object({
    mode: z.enum(['dark', 'light']).default('dark'),
    accent: z
      .string()
      .trim()
      .regex(UI_ACCENT_RE, 'theme.accent debe tener formato hexadecimal #rrggbb.')
      .default('#f38020'),
  })
  .default({ mode: 'dark', accent: '#f38020' });

export type UiTheme = z.infer<typeof UiThemeSchema>;

export const CreateUiFormInputSchema = z.object({
  slug: z
    .string()
    .trim()
    .regex(
      UI_PAGE_SLUG_RE,
      'Slug inválido: usa minúsculas, números y guiones (1-64 caracteres, empezando por letra o número).',
    ),
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).optional(),
  baseId: z.string().trim().min(1).default('default'),
  table: z.string().trim().min(1),
  fields: z.array(UiFormFieldInputSchema).min(1),
  hiddenDefaults: z.record(z.string(), z.unknown()).optional().default({}),
  accessMode: z.enum(['public_submit', 'authenticated']).default('public_submit'),
  allowedUsers: z.array(z.string().trim().min(1)).optional().default([]),
  allowedRoles: z.array(UserRoleSchema).optional().default([]),
  honeypot: z.boolean().optional().default(true),
  submitLabel: z.string().trim().min(1).max(60).optional().default('Enviar'),
  successMessage: z
    .string()
    .trim()
    .min(1)
    .max(400)
    .optional()
    .default('Registro guardado correctamente.'),
  redirectUrl: z
    .string()
    .trim()
    .max(500)
    .regex(
      UI_SAFE_REDIRECT_RE,
      'redirectUrl debe ser una ruta relativa (/...) o URL http(s)://.',
    )
    .optional(),
  theme: UiThemeSchema.optional(),
  enabled: z.boolean().optional().default(true),
});

export type CreateUiFormInput = z.infer<typeof CreateUiFormInputSchema>;

export const CreateUiPageInputSchema = z
  .object({
    type: z.enum(['table', 'kanban', 'list']),
    slug: z
      .string()
      .trim()
      .regex(
        UI_PAGE_SLUG_RE,
        'Slug inválido: usa minúsculas, números y guiones (1-64 caracteres, empezando por letra o número).',
      ),
    title: z.string().trim().min(1).max(120),
    description: z.string().trim().max(500).optional(),
    baseId: z.string().trim().min(1).default('default'),
    table: z.string().trim().min(1),
    viewId: z.string().trim().min(1).optional(),
    visibleFields: z.array(z.string().trim().min(1)).optional(),
    groupBy: z.string().trim().min(1).optional(),
    forcedFilters: z.array(FilterConditionSchema).optional().default([]),
    sorts: z.array(OrderBySchema).optional().default([]),
    accessMode: z.enum(['public_read', 'authenticated']).default('public_read'),
    allowedUsers: z.array(z.string().trim().min(1)).optional().default([]),
    allowedRoles: z.array(UserRoleSchema).optional().default([]),
    allowCreate: z.boolean().optional().default(false),
    allowUpdate: z.boolean().optional().default(false),
    allowDelete: z.boolean().optional().default(false),
    liveSse: z.boolean().optional().default(true),
    pageSize: z.number().int().min(1).max(100).optional().default(25),
    theme: UiThemeSchema.optional(),
    enabled: z.boolean().optional().default(true),
  })
  .superRefine((val, ctx) => {
    if (val.accessMode === 'public_read' && (val.allowCreate || val.allowUpdate || val.allowDelete)) {
      ctx.addIssue({
        code: 'custom',
        message:
          'Las vistas con accessMode="public_read" son de solo lectura. Usa accessMode="authenticated" para habilitar crear/editar/borrar, o ui_create_form para envíos públicos.',
      });
    }
  });

export type CreateUiPageInput = z.infer<typeof CreateUiPageInputSchema>;

export const UpdateUiPageInputSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  fields: z.array(UiFormFieldInputSchema).min(1).optional(),
  hiddenDefaults: z.record(z.string(), z.unknown()).optional(),
  viewId: z.string().trim().min(1).nullable().optional(),
  visibleFields: z.array(z.string().trim().min(1)).nullable().optional(),
  groupBy: z.string().trim().min(1).nullable().optional(),
  forcedFilters: z.array(FilterConditionSchema).optional(),
  sorts: z.array(OrderBySchema).optional(),
  accessMode: UiAccessModeSchema.optional(),
  allowedUsers: z.array(z.string().trim().min(1)).optional(),
  allowedRoles: z.array(UserRoleSchema).optional(),
  allowCreate: z.boolean().optional(),
  allowUpdate: z.boolean().optional(),
  allowDelete: z.boolean().optional(),
  liveSse: z.boolean().optional(),
  honeypot: z.boolean().optional(),
  submitLabel: z.string().trim().min(1).max(60).optional(),
  successMessage: z.string().trim().min(1).max(400).optional(),
  redirectUrl: z
    .string()
    .trim()
    .max(500)
    .regex(UI_SAFE_REDIRECT_RE, 'redirectUrl debe ser una ruta relativa (/...) o URL http(s)://.')
    .nullable()
    .optional(),
  pageSize: z.number().int().min(1).max(100).optional(),
  theme: UiThemeSchema.optional(),
  enabled: z.boolean().optional(),
});

export type UpdateUiPageInput = z.infer<typeof UpdateUiPageInputSchema>;

export interface UiPageRecord {
  id: string;
  slug: string;
  type: UiPageType;
  title: string;
  description?: string;
  baseId: string;
  tableSlug: string;
  viewId?: string;
  accessMode: UiAccessMode;
  allowedUsers: string[];
  allowedRoles: UserRole[];
  enabled: boolean;
  fields?: UiFormFieldConfig[];
  hiddenDefaults?: Record<string, unknown>;
  visibleFields?: string[];
  groupBy?: string;
  forcedFilters: FilterCondition[];
  sorts: OrderBy[];
  allowCreate: boolean;
  allowUpdate: boolean;
  allowDelete: boolean;
  liveSse: boolean;
  honeypot: boolean;
  submitLabel: string;
  successMessage: string;
  redirectUrl?: string;
  pageSize: number;
  theme: UiTheme;
  createdAt: string;
  updatedAt: string;
}

export interface UiRouterDeps {
  uiStore: UiStore;
  store: SqliteStoreCore;
  airtable: AirtableEngine;
  hub: EventHub;
  authStore: AuthStore;
  principal: AuthPrincipal | null;
  verifyRootToken?: (token: string) => Promise<boolean> | boolean;
  getRootSecretFingerprint?: () => string | undefined;
  clientIp?: string;
  trustProxyHeaders?: boolean;
}
