# src

Node HTTP/stdio y Worker, datos relacionales, control de acceso, eventos push y superficies MCP.

El [inventario generado](../docs/INVENTORY.md) enumera módulos, herramientas, recursos, plantillas y tablas de los perfiles Node y Worker. Se regenera con `npm run build && npm run docs:inventory`; CI comprueba que coincide.

## Archivos

- [index.ts](index.ts)
- [types.ts](types.ts)
- [worker.ts](worker.ts)

## Contrato vigente

Consulta [arquitectura](../docs/ARCHITECTURE.md) y [correcciones EGM](../docs/EGM-REMEDIATION.md). Los informes VERIFICACION-* documentan pruebas históricas, no un inventario actual.

## Chat privado

[chat/README.md](chat/README.md) describe los canales privados conservados del despliegue concurrente. Sus mensajes y callbacks se mantienen separados del log genérico.
