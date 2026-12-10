# src/mcp

Registro de herramientas/recursos, MCP Apps, formularios, vistas guardadas, papelera, administración y adaptadores HTTP/SSE.

El [inventario generado](../../docs/INVENTORY.md) enumera módulos, herramientas, recursos, plantillas y tablas de los perfiles Node y Worker. Se regenera con `npm run build && npm run docs:inventory`; CI comprueba que coincide.

## Archivos

- [airtableTools.ts](airtableTools.ts)
- [appSurface.ts](appSurface.ts)
- [appWidget.ts](appWidget.ts)
- [authTools.ts](authTools.ts)
- [contentSurface.ts](contentSurface.ts)
- [createServer.ts](createServer.ts)
- [entryForms.ts](entryForms.ts)
- [eventsExtension.ts](eventsExtension.ts)
- [httpServer.ts](httpServer.ts)
- [incomingWebhookHttp.ts](incomingWebhookHttp.ts)
- [listPresentation.ts](listPresentation.ts)
- [listQueries.ts](listQueries.ts)
- [listQueryConfig.ts](listQueryConfig.ts)
- [nativeTrashForms.ts](nativeTrashForms.ts)
- [navigationCatalog.ts](navigationCatalog.ts)
- [navigationStreams.ts](navigationStreams.ts)
- [recordPresentation.ts](recordPresentation.ts)
- [recoveryTools.ts](recoveryTools.ts)
- [relationsTools.ts](relationsTools.ts)
- [savedNavigation.ts](savedNavigation.ts)
- [savedViews.ts](savedViews.ts)
- [trashAppSurface.ts](trashAppSurface.ts)
- [uiTimeZone.ts](uiTimeZone.ts)
- [uiTools.ts](uiTools.ts)
- [userAdminSurface.ts](userAdminSurface.ts)
- [userAdminWidget.ts](userAdminWidget.ts)
- [vaultTools.ts](vaultTools.ts)
- [visualization.ts](visualization.ts)
- [webhooksSurface.ts](webhooksSurface.ts)
- [webhooksWidget.ts](webhooksWidget.ts)
- [webhookTools.ts](webhookTools.ts)

## Contrato vigente

Consulta [arquitectura](../../docs/ARCHITECTURE.md) y [correcciones EGM](../../docs/EGM-REMEDIATION.md). Los informes VERIFICACION-* documentan pruebas históricas, no un inventario actual.

- [apiTools.ts](apiTools.ts)
- [apiWidget.ts](apiWidget.ts)

## Chat privado en Node

[chatTools.ts](chatTools.ts) registra las herramientas y el catálogo propio. [chatWidget.ts](chatWidget.ts) conserva el widget completo. El perfil Worker omite esta superficie porque no monta su transporte HTTP. El inventario generado enumera el catálogo efectivo de cada perfil.
