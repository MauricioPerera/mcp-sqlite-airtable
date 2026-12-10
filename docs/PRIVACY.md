# Instalación limpia y privacidad

El repositorio distribuye código, configuración de ejemplo, documentación genérica y pruebas con datos ficticios. Una base nueva inicializa el esquema interno y la base lógica predeterminada; los datos de otra instalación no forman parte del producto.

Las conversaciones, usuarios y credenciales, suscripciones, webhooks, entregas, archivos SQLite, WAL/SHM, papelera, respaldos y exportaciones pertenecen al almacenamiento privado de cada operador. Mantén ese almacenamiento y los archivos de entorno fuera del checkout público y de los artefactos de distribución.

Las plantillas son opcionales. Sus registros son ficticios y no proceden de una base en producción. No ejecutes pruebas contra una base con datos reales: usa una base temporal aislada.

## Antes de publicar

```bash
npm run check:privacy -- --staged
npm test
npm run build
npm pack --dry-run
```

`check:privacy` revisa los archivos que Git va a distribuir. Bloquea bases SQLite incluso con otra extensión, archivos de entorno reales, respaldos/exportaciones, claves privadas, formatos habituales de tokens, direcciones de instancias, enlaces a chats privados e identificadores de usuarios reales. Sus errores indican archivo, regla y línea; no imprimen el valor detectado. Los JSON nuevos requieren revisión explícita de la lista permitida del verificador.

El control se ejecuta también en CI. Complementa la revisión humana: un detector automático no puede reconocer todos los datos privados posibles. `.gitignore` evita incorporaciones accidentales y la lista `files` del paquete npm limita su contenido a código compilado, instrucciones públicas y el ayudante de conexión.

No publiques informes del operador, capturas de su cuenta, resultados de pruebas en producción ni respaldos Git que puedan conservar material retirado. Si un secreto llegó a ser público, revócalo o rótalo; borrar un archivo no invalida una credencial.

## Historial y copias anteriores

Eliminar un archivo del último commit no lo elimina de los anteriores. Una purga de historial cambia los identificadores de los commits afectados; después se necesita un clon nuevo o reconciliar las ramas locales. No vuelvas a fusionar una copia antigua que conserve material retirado.

Las copias ya descargadas, forks, referencias de pull requests y cachés del proveedor pueden sobrevivir a una limpieza. Para retirar contenido de esas superficies, utiliza los procedimientos de eliminación de datos sensibles de GitHub. Conserva cualquier copia de recuperación únicamente en almacenamiento privado.

Para activar la comprobación antes de cada commit en tu clon, ejecuta `git config core.hooksPath .githooks`. El hook revisa el índice que se va a confirmar y exige una dirección `noreply` de GitHub. CI comprueba también la identidad del commit publicado.

El hook de pre-push revisa también el historial alcanzable de cada rama enviada, incluso archivos ya borrados, para impedir que una rama antigua vuelva a publicar material retirado. Puedes ejecutarlo manualmente con `npm run check:privacy -- --history=HEAD`.
