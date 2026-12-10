# src/setup

Asistente local de Cloudflare. El nombre efectivo se propaga a build, binding y deploy; las opciones vacías eliminan secretos anteriores y false se escribe explícitamente.

El [inventario generado](../../docs/INVENTORY.md) enumera módulos, herramientas, recursos, plantillas y tablas de los perfiles Node y Worker. Se regenera con `npm run build && npm run docs:inventory`; CI comprueba que coincide.

## Archivos

- [cli.ts](cli.ts)
- [cloudflareOps.ts](cloudflareOps.ts)
- [setupServer.ts](setupServer.ts)
- [uiHtml.ts](uiHtml.ts)

## Contrato vigente

Consulta [arquitectura](../../docs/ARCHITECTURE.md) y [correcciones EGM](../../docs/EGM-REMEDIATION.md). Los informes VERIFICACION-* documentan pruebas históricas, no un inventario actual.
