# Conectar AgentBase a ChatGPT Dot

Con **AgentBase en modo Node.js/HTTP** podés hacer que un formulario despierte a un Dot por webhook, sin consultar periódicamente la tabla. La conexión y el evento son dos pasos distintos: vos autorizás al MCP por OAuth, y el Dot crea la suscripción.

## 1. Generá un token para una sola tabla

Usá Node.js 24 y las dependencias de AgentBase instaladas. Elegí una tabla existente de prueba (por ejemplo, base `dot_demo`, tabla `respuestas`). Con `MCP_API_TOKEN` disponible **solo en el entorno del proceso administrador**, ejecutá:

```bash
npm run --silent dot:token -- --url https://agentbase.example.com/mcp \
  --base dot_demo --table respuestas
```

Si lo ejecutás en el VPS y el token administrador está en un archivo de entorno del servicio, Node puede leerlo directamente, sin copiarlo ni imprimirlo. Ajustá la ruta y el puerto a tu servicio y usá una cuenta que ya tenga permiso de leer ese archivo:

```bash
node --env-file=/etc/mcp-airtable/server.env scripts/dot-token.mjs \
  --url http://127.0.0.1:8795/mcp --base dot_demo --table respuestas
```

El comando imprime un **token temporal `mcp_u_…`** una sola vez. Tiene solo lectura y eventos sobre esa tabla, sin escritura, acceso administrativo ni SQL libre. Vence en 30 minutos; podés ajustar el plazo con `--ttl-minutes` (de 5 a 120). Copiá el token desde tu terminal local y pegalo solo en la pantalla de autorización de AgentBase. No lo pegues en el chat ni uses el token administrador para autorizar al Dot. Conservá el ID del usuario que imprime el comando para poder revocarlo.

## 2. Conectá el servidor en ChatGPT

1. Abrí [Plugins de ChatGPT](https://chatgpt.com/plugins) y elegí **+ → Agregar servidor MCP personalizado**. La ficha de un plugin guardado no reemplaza este paso.
2. Ingresá la **URL pública HTTPS de tu AgentBase terminada en `/mcp`** y elegí **OAuth**.
3. En el consentimiento de AgentBase elegí **Token**, pegá el `mcp_u_…` y autorizá. Con ese token no necesitás usuario ni contraseña.

El servidor debe anunciar `events` y publicar el descubrimiento OAuth en su URL pública. Si la opción de servidor personalizado no aparece, revisá la disponibilidad en tu cuenta o espacio de trabajo. [Guía oficial de conexión](https://developers.openai.com/plugins/deploy/connect-chatgpt#add-the-mcp-server).

## 3. Probá el despertar sin sondeo

Prepará un formulario de AgentBase (`ui_create_form`) vinculado a la tabla de prueba, con un solo campo de texto. En el chat del Dot, pedile:

> Suscribite en AgentBase a `sqlite.record.created` solo para la base `dot_demo` y la tabla `respuestas`. Cuando una fila llegue por webhook, respondé acá con su texto ficticio, sin sondeo, y desactivá esa suscripción de prueba después del primer evento.

Si el selector pide el nombre físico de la tabla, usá el que imprime el comando, por ejemplo `dot_demo__respuestas`. **Esperá a que el Dot confirme la suscripción antes de enviar el formulario.** Enviá un solo texto ficticio y no vuelvas a escribir en el chat. La prueba pasa si recibís una respuesta disparada por ese envío. ChatGPT suministra el callback y su secreto de firma; no hace falta configurarlos a mano. [Protocolo MCP Events de OpenAI](https://developers.openai.com/plugins/build/mcp-events#test-in-chatgpt).

Al terminar, verificá que la suscripción de prueba esté desactivada. Para revocar la credencial antes del vencimiento, desactivá ese usuario temporal con `auth_update_user` usando su ID y `enabled: false`.
