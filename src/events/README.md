# src/events

Filtrado, entrega firmada con DNS fijado, receptores, deduplicación, outbox persistente e intentos.

El [inventario generado](../../docs/INVENTORY.md) enumera módulos, herramientas, recursos, plantillas y tablas de los perfiles Node y Worker. Se regenera con `npm run build && npm run docs:inventory`; CI comprueba que coincide.

## Archivos

- [boundedSse.ts](boundedSse.ts)
- [eventHub.ts](eventHub.ts)
- [filterEngine.ts](filterEngine.ts)
- [webhookDispatcher.ts](webhookDispatcher.ts)
- [webhookManager.ts](webhookManager.ts)
- [webhookOutbox.ts](webhookOutbox.ts)

## Contrato vigente

Consulta [arquitectura](../../docs/ARCHITECTURE.md) y [correcciones EGM](../../docs/EGM-REMEDIATION.md). Los informes VERIFICACION-* documentan pruebas históricas, no un inventario actual.
