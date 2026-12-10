# Iconos por tabla

Abre una tabla o una de sus vistas y pulsa **Configurar tabla**. En **Icono de la tabla**, elige un icono, revisa la vista previa y pulsa **Guardar icono**. **Tabla** restaura el icono predeterminado. **Cancelar** descarta la selección.

La selección usa 25 iconos de Lucide incluidos en el widget, sin CDN ni solicitudes externas de iconos. Se guarda por tabla física y se muestra en la barra lateral y en el explorador. Las vistas de consulta guardadas heredan el icono de su tabla; los accesos publicados mantienen su icono explícito.

Guardar requiere permiso de estructura (`schema`) sobre esa tabla. La UI solo muestra la opción a quienes tienen ese permiso; el servidor vuelve a comprobarlo. No cambia columnas, registros, filtros, suscripciones ni permisos.

El servidor anuncia el cambio mediante el canal SSE de navegación existente. La barra lateral actualiza el icono sin polling y conserva abierto el grupo de tablas. La selección persiste en `_mcp_list_ui` y se conserva con la tabla al restaurarla desde la papelera.

Dot también puede consultar las opciones con `list_ui_get` y guardar únicamente el icono con:

```json
{"table":"posts","config":{"icon":"file-text"}}
```

Ejemplos: `file-text` para publicaciones, `message-square` para mensajes, `bell` para alertas y `shopping-cart` para pedidos. Los identificadores desconocidos, URLs y SVG proporcionados como valor se rechazan. La biblioteca y sus atribuciones están en [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
