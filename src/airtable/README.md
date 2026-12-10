# src/airtable

Esquema semántico, fórmulas por dependencias, snapshots, importación tipada, automatizaciones y relaciones transaccionales entre bases.

El [inventario generado](../../docs/INVENTORY.md) enumera módulos, herramientas, recursos, plantillas y tablas de los perfiles Node y Worker. Se regenera con `npm run build && npm run docs:inventory`; CI comprueba que coincide.

## Archivos

- [airtableEngine.ts](airtableEngine.ts)
- [automationEngine.ts](automationEngine.ts)
- [baseSnapshot.ts](baseSnapshot.ts)
- [fieldEngine.ts](fieldEngine.ts)
- [formulaEngine.ts](formulaEngine.ts)
- [publicAutomation.ts](publicAutomation.ts)
- [relationsEngine.ts](relationsEngine.ts)
- [templates.ts](templates.ts)
- [types.ts](types.ts)

## Contrato vigente

Consulta [arquitectura](../../docs/ARCHITECTURE.md) y [correcciones EGM](../../docs/EGM-REMEDIATION.md). Los informes VERIFICACION-* documentan pruebas históricas, no un inventario actual.
