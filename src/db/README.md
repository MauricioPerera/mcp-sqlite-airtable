# src/db

SQLite, drivers Node y Durable Object, transacciones, historial, suscripciones con propietario/grant y respaldos recuperables en tablas de archivo.

El [inventario generado](../../docs/INVENTORY.md) enumera módulos, herramientas, recursos, plantillas y tablas de los perfiles Node y Worker. Se regenera con `npm run build && npm run docs:inventory`; CI comprueba que coincide.

## Archivos

- [durableObjectSqlDriver.ts](durableObjectSqlDriver.ts)
- [nodeSqliteDriver.ts](nodeSqliteDriver.ts)
- [sqlDriver.ts](sqlDriver.ts)
- [sqliteStore.ts](sqliteStore.ts)
- [sqliteStoreCore.ts](sqliteStoreCore.ts)
- [sqlSafety.ts](sqlSafety.ts)
- [trashDiskStore.ts](trashDiskStore.ts)
- [trashStore.ts](trashStore.ts)

## Contrato vigente

Consulta [arquitectura](../../docs/ARCHITECTURE.md) y [correcciones EGM](../../docs/EGM-REMEDIATION.md). Los informes VERIFICACION-* documentan pruebas históricas, no un inventario actual.
