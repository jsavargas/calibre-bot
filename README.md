# calibre-bot

Bot de Telegram para buscar y descargar EPUBs subidos a un grupo de Telegram,
escrito en **Node.js** y desplegado en **Vercel** (función serverless en
`/api/webhook`) leyendo los enlaces desde **Upstash Redis**. También puede
ejecutarse en local por polling (`npm start`).

Es independiente del subidor (`upload`, en Python), que envía los EPUBs a Telegram
y publica sus referencias en Upstash Redis.

## Archivos

- `bot.js`: lógica de comandos, consultas a Upstash Redis y llamadas HTTP a la API
  de Telegram (`fetch` nativo, sin frameworks de bot).
- `api/webhook.js`: función serverless de Vercel (`export default { fetch }`).
  - `GET`: healthcheck JSON (`{"ok":true,"service":"calibre-bot","version":...}`).
  - `POST`: recibe updates de Telegram (valida `WEBHOOK_SECRET` si está definida).
- `scripts/poll.mjs`: runner local por polling (`npm start`).
- `package.json`: `"type": "module"`, Node `24.x` y única dependencia (`@upstash/redis`).
- `vercel.json` y `public/index.html`: publican como estático únicamente `public/`
  (así `bot.js` no queda accesible por HTTP) y fijan `framework: null`.
- `.env.example`: solo `TOKEN` y `ADMIN`.

> **No pongas `index.js`, `server.js` ni `app.js` en la raíz del repo.** Vercel los
> detecta como servidor HTTP único montado en `/`, ignora `api/webhook.js` y exige
> que ese archivo tenga `export default` de servidor (si no, falla con
> `Invalid export found in module "/var/task/index.mjs"`). Por eso el polling
> local vive en `scripts/poll.mjs`.

## Variables de entorno (en Vercel → Production)

| Variable | Obligatoria | Origen / Uso |
| --- | --- | --- |
| `TOKEN` | Sí | Token del bot de Telegram (`@BotFather`). |
| `ADMIN` | Sí | User ID numérico de Telegram autorizado a usar los comandos. |
| `KV_REST_API_URL` / `KV_REST_API_TOKEN` | Sí* | Las inyecta automáticamente al conectar Upstash a Vercel (*también acepta `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`). |
| `WEBHOOK_SECRET` | Opcional (recomendada) | Si existe, exige la cabecera `X-Telegram-Bot-Api-Secret-Token` con ese valor (si no, devuelve `401`). |

Después de crear o cambiar variables en Vercel hay que hacer **Redeploy**.

## Estructura en Upstash Redis

La escribe el script `upload_upstash.py` (en la carpeta del subidor):

- `books:ids` — *Set* con los `message_id` de los EPUBs subidos a Telegram (`estado='ok'`).
- `book:<message_id>` — JSON del libro (`calibre_id`, `titulo`, `autor`, `serie`,
  `fecha`, `chat_id`, `message_id`, `cover_message_id`).
- `authors` — *Hash* `author_id` → `{ id, nombre, normalizado }` (sin acentos y en minúsculas).
- `author:<author_id>:books` — *Set* de `message_id` de los libros de ese autor.
- `title:w:<palabra>` — *Set* de `message_id` cuyo título contiene esa palabra normalizada
  (minúsculas, sin tildes, `[a-z0-9]+`). Índice invertido usado por `/title` y `/all`.
- `title:words:all` — *Set* con todas las palabras presentes en `title:w:*` (lo usa el
  script `index_upstash.py` para reconstruir el índice limpiamente sin `SCAN`).
- `allowed_groups` — *Set* mantenido por el bot con los `chat_id` de grupos autorizados
  mediante `/addgroup` (lo escriben `/addgroup` y `/delgroup`).

Los `/bm<message_id>` no suben archivos a Vercel: el bot usa `copyMessage` contra la
API de Telegram, copiando primero la portada (`cover_message_id`, o `message_id - 1`
como respaldo) y después el EPUB desde el grupo original (`chat_id`).

## Despliegue y activación del webhook

1. **Settings → General** en Vercel:
   - **Framework Preset**: `Other` (o sin framework; `vercel.json` fija `"framework": null`
     y `maxDuration: 60` para `api/webhook.js`).
   - **Root Directory**: `.` (la raíz de este repo).
   - **Build Command**: sin override (Vercel instala dependencias solo).
2. En **Settings → Environment Variables** (marca **Production**): `TOKEN`, `ADMIN`
   y las de Upstash (`KV_REST_API_URL` y `KV_REST_API_TOKEN` las crea la integración).
   Opcionalmente `WEBHOOK_SECRET`.
3. Haz **Redeploy**. Comprueba en el navegador:
   `https://<tu-proyecto>.vercel.app/api/webhook` → debe responder JSON con
   `"ok":true` y la versión actual (no un `500`).
4. Registra el webhook en Telegram (sustituye `<TOKEN>`; usa `secret_token` solo si
   definiste `WEBHOOK_SECRET` en Vercel):

   ```sh
   # Con WEBHOOK_SECRET:
   curl "https://api.telegram.org/bot<TOKEN>/setWebhook" \
     -d "url=https://<tu-proyecto>.vercel.app/api/webhook" \
     -d "secret_token=<WEBHOOK_SECRET>"

   # Sin WEBHOOK_SECRET:
   curl "https://api.telegram.org/bot<TOKEN>/setWebhook" \
     -d "url=https://<tu-proyecto>.vercel.app/api/webhook"
   ```

5. Verifica el registro (sin errores `last_error_message`):
   `https://api.telegram.org/bot<TOKEN>/getWebhookInfo`

> Un mismo token de bot no puede usar polling y webhook a la vez. Si arrancas
> `npm start` en local, ejecuta `deleteWebhook` y deja de recibir updates en Vercel
> hasta que vuelvas a llamar a `setWebhook`. Y si tienes un contenedor antiguo de
> `bot.py` haciendo polling con el mismo token, detenlo.

## Comandos y permisos

- El **`ADMIN`** puede usar el bot en cualquier chat (privado o grupo) y es el
  **único** que puede añadir o quitar grupos autorizados.
- Un **grupo autorizado** (tras ejecutar `/addgroup` en él) permite a **todos sus
  miembros** usar los comandos de consulta y descarga de libros.
- Cualquier otra persona fuera de esos grupos recibe `No autorizado.`.

| Comando | Quién | Resultado |
| --- | --- | --- |
| `/addgroup` | Solo `ADMIN`, dentro de un grupo | Guarda el `chat_id` del grupo en `allowed_groups` (Upstash) para que sus miembros consulten libros. Verifica con `SISMEMBER` que quedó guardado y responde confirmando. |
| `/delgroup` | Solo `ADMIN`, dentro de un grupo | Quita ese grupo de `allowed_groups` (deja de autorizar a sus miembros). |
| `/diag` | Solo `ADMIN` (cualquier chat) | Diagnóstico en vivo: `chat_id`/`chat_type`, tu `user_id` vs `ADMIN`, si el bot es miembro del grupo y puede escribir, si el grupo está en `allowed_groups`, lista de `allowed_groups` y prueba real de escritura (`SADD`+`DEL`) en Upstash. |
| `/events` | Solo `ADMIN` (cualquier chat) | Muestra por Telegram los últimos ~45 pasos/eventos guardados en Redis (`bot:events`), sin tener que entrar en Vercel. |
| `/start` | `ADMIN` o grupo autorizado | Bienvenida y ayuda breve. |
| `/id` | `ADMIN` o grupo autorizado | Chat ID y user ID. |
| `/version` | `ADMIN` o grupo autorizado | Versión del bot. |
| `/count` | `ADMIN` o grupo autorizado | Cantidad de libros subidos a Telegram registrados en Upstash. |
| `/autor` | `ADMIN` o grupo autorizado | Hasta 30 autores aleatorios con sus libros subidos. |
| `/autor <texto>` | `ADMIN` o grupo autorizado | Filtra autores por texto (sin distinguir acentos ni mayúsculas). |
| `/title` y `/title <texto>` | `ADMIN` o grupo autorizado | Busca libros por título usando el índice invertido `title:w:*` (ignora tildes y mayúsculas, admite varias palabras en cualquier orden y fragmentos de palabra). Devuelve hasta 30 resultados con su `/bm<message_id>`. Sin texto, muestra 30 libros aleatorios. |
| `/all` y `/all <texto>` | `ADMIN` o grupo autorizado | Búsqueda combinada por **título o autor** (hasta 30 resultados con `/bm<message_id>`; prioriza coincidencias de título exacta y de autor). Sin texto, muestra 30 libros aleatorios. |
| `/ax<id>` | `ADMIN` o grupo autorizado | Libros de ese autor (`id` numérico de autor) con su `/bm<message_id>` y el enlace `/tdax<id>`. |
| `/tdax<id>` y `/tdax<id> <desde>` | `ADMIN` o grupo autorizado | Descarga los libros de ese autor en el chat en **tandas** (portada + EPUB, ordenados por título). En grupos envía **5 libros por tanda** con pausa (~3,15 s entre mensajes) para no superar el límite de ~20 mensajes/minuto de Telegram; en privado envía **20 por tanda**. Si quedan más, el resumen incluye el enlace para continuar (por ejemplo `/tdax123 6`). También admite `/tdax<id>@<bot> <desde>`. |
| `/bm<id>` | `ADMIN` o grupo autorizado | Copia la portada y el EPUB al chat donde se ejecutó (`id` = `message_id`). |

Requisitos para que `/addgroup` funcione bien en un grupo:
1. El bot debe estar **dentro de ese grupo** y tener **permiso para enviar mensajes**
   (si no puede enviar, no podrá ni responder ni copiar los EPUBs con `copyMessage`).
2. En grupos el bot recibe igualmente todos los comandos que empiezan por `/` aunque
   tenga activado el modo privacidad de BotFather. También acepta el formato con
   mención (`/count@TuBot`, `/autor platon@TuBot`, `/bm123@TuBot`).

### Límites de ritmo de Telegram (flood control)

- Si Telegram responde `429 Too Many Requests` (`retry after N`), el bot **espera
  `N + 1` segundos y reintenta solo** (tanto en `copyMessage` como en `sendMessage`),
  registrando un evento `telegram_rate_limit_wait` en `bot:events`. El aviso privado
  al `ADMIN` solo se envía si el fallo persiste tras los reintentos o no es de ritmo.
- En grupos Telegram limita a unos **20 mensajes por minuto** por bot aunque sea
  administrador. Por eso `/tdax` separa los mensajes ~3,15 s en grupos, usa tandas
  cortas y corta limpio antes del `maxDuration: 60` configurado en `vercel.json`
  (plan Hobby admite hasta 60 s), dejando el comando exacto para continuar la tanda.

## Subir libros de prueba desde `library.db` a Upstash

Desde la carpeta del subidor (donde están `data/library.db` y `.upstash`):

```sh
python3 upload_upstash.py 10         # sube los últimos 10 EPUBs con estado='ok'
python3 upload_upstash.py 50         # sube 50
python3 upload_upstash.py 10 --all   # los 10 primeros por orden de message_id
```

Es idempotente: volver a ejecutarlo no duplica libros. Solo usa la librería estándar
de Python. Cada libro que sube también actualiza automáticamente su entrada en el
índice de títulos (`title:w:<palabra>` y `title:words:all`).

Para construir o reconstruir completo el índice de títulos de todos los libros que ya
están en `books:ids` de Upstash (por ejemplo después de una primera subida grande o si
corriges títulos en bloque), ejecuta una vez desde la carpeta del subidor:

```sh
python3 index_upstash.py
```

Borra únicamente las claves `title:w:*` listadas en `title:words:all` y vuelve a crearlas
en unos segundos leyendo `book:<message_id>` desde Upstash.

## Logs y diagnóstico en Vercel

El bot escribe **una línea JSON por evento** (sin secretos: nunca registra `TOKEN`,
`WEBHOOK_SECRET` ni tokens de Redis). Para verlos:

1. Entra en tu proyecto en Vercel (`calibre-bot`) → pestaña **Logs** (o
   **Observability → Logs**).
2. Filtra por **Production** y manda un comando al bot. Puedes buscar por `event`
   (por ejemplo `"telegram_api_error"` o `"auth_denied"`).

### Traza paso a paso de cada comando (`command_step`)

Cada vez que llega un comando (`/count`, `/addgroup`, `/autor`, `/bm`, etc.) el bot escribe
varios logs `event: "command_step"` (o `command_step_error` si falla ese paso) con el mismo
formato JSON de una línea (`console.log(JSON.stringify(...))`). Incluyen:

- `command`: comando (`count`, `addgroup`…).
- `step`: paso concreto (por ejemplo `parseado`, `inicio`, `check_allowed_groups_ok`,
  `redis_SCARD_inicio`, `redis_SCARD_ok`, `redis_SADD_allowed_groups_inicio`,
  `redis_SADD_allowed_groups_ok`, `redis_SISMEMBER_verificacion`,
  `telegram_sendMessage_inicio`, `telegram_sendMessage_ok`, `fin`).
- `msg`: explicación en español del paso que se está ejecutando.
- `chat_id`, `user_id`, `ms` / `ms_total` (tiempos en ms), y el dato del paso (`total`, `allowed`, `sent_message_id`, `description` de Telegram en errores…).

Todos esos pasos (y los `update_received`, `perm_check`, `auth_denied`, `telegram_api_error`…)
se guardan también en la lista **`bot:events` de Upstash** (últimos 200), así que escribiendo
**`/events`** en Telegram los puedes leer directamente.

Además: si un `/addgroup` falla o el bot no puede escribir en un grupo, el bot **envía un aviso
privado al `ADMIN`** con el motivo exacto. Si Telegram devuelve
`not enough rights to send text messages` (por ejemplo en grupos donde solo los admins pueden
escribir y el bot tiene `status: "member"`), el bot calcula los permisos reales cruzando
`getChatMember` con `chat.permissions` (`getChat`) y te envía **por privado** el resultado
del comando (por ejemplo el total de `/count` o el informe de `/diag`), los permisos que le
faltan (`texto`, `EPUBs/documentos`, `portadas/fotos`) y cómo arreglarlo (hacer admin a
`@Bibliomantibot` o darle permiso individual de enviar mensajes y archivos). Y si alguien intenta `/addgroup` sin ser `ADMIN`
(o escribiendo como administrador anónimo, que llega con `from.id = 1087968824` y `sender_chat`),
también queda en `bot:events` y se avisa al `ADMIN` en privado.

### Tabla general de eventos

| `event` | Qué te dice |
| --- | --- |
| `webhook_post_received` | Llegó un `POST` a Vercel (`has_secret_config` y `has_secret_header` indican si hay secreto configurado y si vino en la cabecera). Si no aparece, Telegram no está llamando a Vercel. |
| `webhook_unauthorized` | Devolvió `401`: `got_length` y `expected_length` (solo longitudes) ayudan a detectar `WEBHOOK_SECRET` mal copiado o `secret_token` distinto en `setWebhook`. |
| `update_received` | Qué mensaje llegó: `chat_id`, `chat_type` (`private`/`group`/`supergroup`), `user_id` y `text`. |
| `auth_denied` | Respondió `No autorizado.` y el `reason` exacto (`not_admin_and_chat_not_in_allowed_groups`, `only_admin_can_manage_groups`, `redis_error_checking_allowed_groups`). |
| `auth_ok` | Entró autorizado y si fue `via: "admin"` o `via: "allowed_group"`. |
| `addgroup_attempt` / `addgroup_ok` / `addgroup_rejected` | Flujo de `/addgroup` (`was_new: false` significa que ese grupo ya estaba en la lista). |
| `delgroup_attempt` / `delgroup_ok` | Flujo de `/delgroup`. |
| `autor_query` / `ax_query` / `command_ok` | Resultados de consulta (`shown`, `books`, `total`) y `db_ms` (latencia con Upstash en ms). `authors_filter_detail` muestra cuántos autores totales tiene el hash. |
| `bm_start` / `bm_ok` | Qué libro (`message_id`), portada (`cover_id`) y de qué grupo origen (`source_chat_id`) está copiando y a qué `chat_id` destino. |
| `bm_cover_failed_continue_with_epub` | No pudo copiar la portada, pero sigue e intenta mandar el EPUB (mirar `description` del error de Telegram en ese mismo evento o en `telegram_api_error`). |
| `bm_epub_failed` | Falló la copia del EPUB (Telegram devuelve el motivo exacto en `description`). |
| `telegram_api_error` | **Clave:** error devuelto por la API de Telegram (`description`, `telegram_error_code` y `parameters` —por ejemplo `retry_after` si da 429—). |
| `telegram_network_error` | Timeout o fallo de red hablando con Telegram. |
| `command_error` | Fallo leyendo Upstash (`step` indica qué consulta era) con `error` y `stack`. |
| `group_auth_redis_error` | No pudo comprobar `allowed_groups` en Redis (por eso deniega por seguridad). |
| `unknown_command` / `update_ignored` | Llegó un mensaje pero no es un comando reconocido (ej. `/ax 123` con espacio en vez de `/ax123`) o no tiene texto. |
| `webhook_process_error` / `webhook_done` | Error global del update con `stack`, o fin correcto con `duration_ms` total. |

Errores típicos de `telegram_api_error` (`description`):

- `Forbidden: bot was blocked by the user`: el usuario tiene bloqueado al bot en privado (debe desbloquearlo o escribirle primero).
- `Bad Request: chat not found`: el `chat_id` de destino no existe para el bot (bot no está en el grupo o `chat_id` mal).
- `Forbidden: bot was kicked from the ... chat`: te expulsaron al bot del grupo origen de los EPUBs o del grupo autorizado; vuelve a meterlo.
- `Bad Request: message to copy not found`: el mensaje EPUB o portada fue borrado en el grupo origen (o el `message_id` no es de ese chat).
- `Forbidden: bot is not a member of the ... chat` / `not enough rights to send ...`: el bot no tiene permiso de enviar mensajes/copiar en ese grupo; dale permisos de administrador o permiso de escribir.

## Ejecución local (polling)

Solo para probar en local (desactiva el webhook de ese token al arrancar):

```sh
npm install
# .env debe contener TOKEN y ADMIN. Las claves de Upstash se leen de
# las variables de entorno o de ../.upstash automáticamente.
npm start
```
