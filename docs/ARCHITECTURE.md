# Arquitectura de AgentBase

El [inventario generado](INVENTORY.md) es la referencia verificable de módulos y discovery MCP para Node y Worker. Los catálogos de una instancia vacía difieren de los de una base que tiene tipos y vistas configurados.

## Datos y recuperación

Node utiliza SQLite local; Worker utiliza SQLite del Durable Object mediante el mismo driver abstracto. AirtableEngine añade bases lógicas, campos semánticos, vistas y automatizaciones. Las relaciones copian campos físicos entre tablas y bases de la misma instancia; participan en la transacción que produce el cambio. Los ciclos y conflictos revierten toda la operación.

Las fórmulas se calculan por dependencias, independientemente del orden de presentación; se rechazan referencias ausentes y ciclos al cambiar el esquema. Las dependencias persistidas que todavía no tienen una migración segura bloquean el renombre y explican qué objeto debe actualizarse.

La papelera usa tablas SQLite de archivo y resúmenes SHA-256. No tiene un límite de 32 MB ni una caducidad automática. La restauración aplica todos los cambios primero y valida relaciones antes de consumir el respaldo. Las copias activas se reconcilian contra el origen actual. Un origen ausente, un propietario revocado o un conflicto conservan el respaldo y revierten la restauración. La validación no depende del límite de notificaciones individuales; la restauración selectiva conserva los registros no elegidos.

Los snapshots exportan hasta 10000 filas por tabla e indican truncación. El importador no impone el antiguo máximo global de 5000; mantiene una única transacción. Un snapshot truncado no sustituye un respaldo SQLite íntegro. Las referencias literales tipadas se remapean a las nuevas identidades; las ambiguas se rechazan. JSON conserva valores y tipos. El CSV exportado identifica su dialecto mediante `$agentbase.csv.v1`: distingue los apóstrofos originales de la protección para hojas de cálculo; la importación y la vista previa reconocen ese marcador. Un CSV externo sin marcador mantiene el contrato de importación literal anterior.

## Eventos y autorización

Los event writers síncronos participan en la transacción. Después del commit, un único drenaje ordenado publica los eventos; las escrituras disparadas por listeners se incorporan a ese drenaje. Una profundidad causal interna conserva el límite de automatizaciones al diferir emisiones. Un fallo de un listener no revierte datos ya confirmados ni impide los demás listeners.

Las suscripciones guardan propietario y versión de autorización. Las creadas con OAuth también quedan ligadas a ese access token y no duran más que él: SEP devuelve refreshBefore para renovar con una credencial vigente. Cada entrega comprueba propietario, grant y permisos actuales de lectura y eventos. Las revocadas permanecen bloqueadas en la cola, con su historial. La migración solo atribuye callbacks antiguos respaldados por una configuración administrada o un ID determinista verificable; los desconocidos quedan conservados y bloqueados. Los callbacks antiguos atribuidos se convierten en grants de servicio del propietario; cambiar el token del usuario o el secreto raíz invalida esos grants.

Los streams Node/Worker retienen un resolvedor de la credencial original y lo consultan antes de enviar. La navegación conserva esa misma vigencia. HTMX vuelve a consultar la sesión y cierra si cambia la política de la página. Cada ocurrencia exige read y events sobre su tabla, incluidas las consultas wildcard. Los cursores de escaneo restringidos se cifran y vinculan a identidad y filtros; siguen aceptándose los cursores de eventos entregados para reanudar. Una página vacía con hasMore debe avanzar y drenarse.

REST y HTMX acotan la cola de salida por bytes; el puente Node espera drain. La reconexión recupera desde el último cursor recibido. El cliente listen usa un lease finito, lo renueva sin consultar datos y limpia la suscripción anterior al reconectar. Las alertas volátiles usan entrega acotada independiente del outbox fallido y no inventan una nueva secuencia durable.

## Webhooks y runtimes

Node monta recepción HTTPS, outbox persistente y NavigationStreams. Los envíos Standard Webhooks preservan eventId entre intentos. El transporte público resuelve y valida una sola vez por intento, fija esa dirección en la conexión y conserva Host y TLS del destino original. No sigue redirecciones. Los secretos locales no se devuelven en listados; el vault externo conserva credenciales fuera del modelo y vincula actor, conexión y configuración administrada.

Worker conserva MCP CRUD/Airtable, eventos por stream/recurso y adaptadores REST/HTMX. Omite las superficies MCP Apps que dependen de NavigationStreams, webhooks administrados y herramientas vault de Node. Rechaza callbacks y acciones webhook antes de persistirlos. No anuncia una cola durable o un receptor que no estén montados. Véase discovery de ambos perfiles en el inventario.

## UI y construcción

Los widgets se generan desde JS/CSS por scripts/build-ui.mjs. Los cuatro TS de HTML son salidas generadas; npm run build:ui reconstruye y npm run check:ui compara bytes. El build normal reconstruye la UI. CI comprueba UI, tipos, inventario, tests y bundle Worker.

HTMX reconcilia en cada apertura/reconexión SSE. Antes de sustituir una región conserva todos sus formularios modificados, incluidos selectores múltiples. Un guardado solo permite sustituir la región si no hay otro borrador pendiente. La protección usa un script propio externo y CSP con self.

El asistente Cloudflare valida el destino efectivo del manifiesto y la salida del despliegue. Actualiza las cuatro claves administradas, elimina opciones vacías, escribe false y verifica nombres sin leer valores. Un resultado parcial o no verificable no se comunica como éxito.

## Chat privado

Los canales del equipo usan tablas internas, membresías y una cola de callbacks separadas del log de tablas. Los tickets retienen la credencial original; los callbacks guardan su epoch y, cuando existe, la concesión OAuth. La paginación de mensajes usa posiciones por canal y sus cursores de eventos son opacos. Node monta este transporte; Worker no lo anuncia. Las suscripciones históricas atribuibles se migran como concesiones de servicio; las desconocidas se conservan bloqueadas.
