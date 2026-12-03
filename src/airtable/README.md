# `src/airtable/` — Motor Airtable Headless, Fórmulas AST y Automatizaciones

Capa semántica rica sobre `SqliteStoreCore` que modela bases lógicas aisladas, 19 tipos de campo, vistas guardadas, fórmulas seguras, comentarios, CSV y automatizaciones reactivas.

## Archivos (`7`)

| Archivo | Rol y exportaciones clave |
|---|---|
| `types.ts` | Esquemas Zod v4 e interfaces para los 19 `AirtableFieldType`, `RollupAggregation`, `AirtableBase`, `AirtableTable`, `AirtableView`, `AirtableComment`, `AutomationTrigger`, `AutomationAction` y `AutomationRun`. |
| `formulaEngine.ts` | Parser AST descendente recursivo (`MAX_AST_DEPTH = 64`) sin `eval`: `validateFormula`, `evaluateFormula`, `extractFormulaFieldRefs`, `renameFormulaFieldRef`. Soporta `{Campo}`, notación científica, aritmética/lógica/comparación (con `false` estricto en `<`/`>` con `null`) y 15 funciones (`IF`, `CONCAT`, `UPPER`, `LOWER`, `TRIM`, `LEN`, `ROUND`, `FLOOR`, `CEIL`, `ABS`, `MIN`, `MAX`, `SUM`, `COALESCE`, `IS_BLANK`). |
| `fieldEngine.ts` | `isVirtualField`, `fieldTypeToSqliteType`, `validateAndSerializeFieldValue`, `validateAndSerializeRecord`, `hydrateRecords`, `serializeCsv`, `parseCsv`. Incluye validación calendario real para `date`, neutralización CWE-1236 de inyección CSV (`'`), e hidratación `link`/`lookup`/`rollup`/`formula`. |
| `automationEngine.ts` | `AutomationEngine`, `resolveTemplateValue`. Persiste `_mcp_automations` y `_mcp_automation_runs` (poda a `1,000` ejecuciones/regla), evalúa triggers reactivos, interpola `{{after.*}}`/`{{before.*}}`/`{{event.*}}`, corta bucles con `maxDepth` (`1..20`) y encola webhooks vía `EventHub`. |
| `templates.ts` | `BaseTemplateIdSchema`, `listBaseTemplates`, `applyBaseTemplate`: despliega esquemas completos para `crm`, `kanban` e `inventory`. |
| `baseSnapshot.ts` | `BaseSnapshotSchema` (`v1.0`), `exportBaseSnapshot`, `importBaseSnapshot`, `assertImportBasePermissions`, `sortTablesTopologically`: exportación/importación transaccional completa (esquema, enlaces/ciclos/auto-enlaces con remapeo de IDs, vistas, comentarios, UI HTMX y automatizaciones con secretos redactados). |
| `airtableEngine.ts` | `AirtableEngine`: administra `_mcp_bases`, `_mcp_tables` (`default` sin prefijo; otras bases `<baseId>__<slug>`), `_mcp_fields`, `_mcp_views`, `_mcp_comments`, `withTransaction`, `withAutomationsSuppressed`, índices únicos parciales determinísticos, cascadas de renombrado/borrado en vistas, fórmulas y `_mcp_ui_pages`, `deleteTable` / `findTableByPhysicalName` con protección de links entrantes, limpieza de enlaces colgantes en `deleteRecord`, `upsertRecord`, lotes, `searchRecords` (con pre-filtro RBAC `filterTable`), `getLinkTargetTables`, `exportTable` e `importRecords`. |
