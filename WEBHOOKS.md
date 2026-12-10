# Webhooks de AgentBase

## Runtime Node

Los receptores /webhooks/incoming/:id aceptan POST firmado de Stripe, Standard Webhooks y HMAC. Guardan el JSON completo y la deduplicación; se pueden mapear columnas de destino. Una firma inválida se rechaza antes de crear registros. La verificación {type:"verification",challenge} y la variante legacy {challenge} hacen eco después de verificar la firma y no crean recibos ni filas.

Los emisores tienen una cola SQLite durable de pendientes, leases, reintentos, intentos y resultados. Un reinicio conserva esa información. Reintentar mantiene eventId; no se repiten entregas confirmadas o en curso. La UI permite crear/pausar/archivar, ver recibos, entregas e intentos y reintentar fallos. La papelera devuelve una conexión pausada para reactivación explícita.

La entrega es push: no se consulta periódicamente la tabla. Los temporizadores de reintentos y renovación de credenciales no son polling de datos. Los nuevos recibos llegan a la UI mediante avisos SSE de metadatos y una lectura provocada por el aviso. Al conectar/reconectar se reconcilia el estado actual.

## Acceso y transporte

Cada callback pertenece a una identidad y a una versión de autorización. Una suscripción nueva creada con OAuth queda ligada a la credencial y su expiración; se devuelve refreshBefore para renovarla. Revocar/deshabilitar al propietario, rotar sus credenciales o retirar read/events bloquea entregas futuras. Los trabajos bloqueados se conservan. La migración solo atribuye callbacks antiguos cuando puede verificar su propietario en configuración administrada o en su ID determinista; los demás requieren una nueva vinculación autenticada.

Los callbacks públicos requieren HTTPS y una dirección pública validada que se fija al transporte durante ese intento. Host y comprobación TLS conservan el hostname original. No se siguen redirecciones. Solo una configuración explícita del operador habilita destinos privados para ensayos o infraestructura propia.

Las referencias del vault se crean por las herramientas dedicadas tras verificar la conexión y el actor. Las entradas genéricas no admiten referencias reservadas; el dispatcher verifica además su correspondencia con el propietario y la configuración administrada.

## Alertas extremas

La monitorización avisa de conflictos de restauración, fallos de respaldo, disco insuficiente y entregas agotadas. Si falla la escritura de la alerta/outbox, se intenta un aviso volátil por la cola de transporte acotada y autorizada, sin depender de un job persistido ni inventar una secuencia durable. Si tampoco puede comprobar la autorización, queda el registro stderr; no se promete entregar desde una base totalmente ilegible. Los fallos de una alerta no generan otras alertas recursivas.

## Worker

El perfil Worker no publica herramientas o paneles de webhooks administrados ni vault, ni acepta callbacks o acciones webhook sin los adaptadores Node. Sus streams de eventos MCP/REST siguen disponibles. El [inventario generado](docs/INVENTORY.md) muestra la superficie efectiva de ambos perfiles.

## UI y evidencia

Generar con npm run build:ui; comprobar con npm run check:ui. Las fuentes están en scripts/webhook-ui y widget.js; los TS de HTML son salidas generadas. Los informes VERIFICACION-* documentan pruebas anteriores; consulta la [arquitectura vigente](docs/ARCHITECTURE.md) y el informe EGM del despliegue para el estado posterior.
