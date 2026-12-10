# src/ui

Páginas HTMX, sesiones, filtros obligatorios y SSE; el cliente externo conserva borradores antes de intercambiar regiones.

El [inventario generado](../../docs/INVENTORY.md) enumera módulos, herramientas, recursos, plantillas y tablas de los perfiles Node y Worker. Se regenera con `npm run build && npm run docs:inventory`; CI comprueba que coincide.

## Archivos

- [htmxLiveClient.ts](htmxLiveClient.ts)
- [htmxRenderer.ts](htmxRenderer.ts)
- [htmxRouter.ts](htmxRouter.ts)
- [uiStore.ts](uiStore.ts)
- [uiTypes.ts](uiTypes.ts)

## Contrato vigente

Consulta [arquitectura](../../docs/ARCHITECTURE.md) y [correcciones EGM](../../docs/EGM-REMEDIATION.md). Los informes VERIFICACION-* documentan pruebas históricas, no un inventario actual.
