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

Los `/bm<message_id>` no suben archivos a Vercel: el bot usa `copyMessage` contra la
API de Telegram, copiando primero la portada (`cover_message_id`, o `message_id - 1`
como respaldo) y después el EPUB desde el grupo original (`chat_id`).

## Despliegue y activación del webhook

1. **Settings → General** en Vercel:
   - **Framework Preset**: `Other` (o sin framework; `vercel.json` fija `"framework": null`).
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

## Comandos

Todos requieren ser el usuario `ADMIN` (otros reciben `No autorizado.`).

| Comando | Resultado |
| --- | --- |
| `/start` | Bienvenida y ayuda breve. |
| `/id` | Chat ID y user ID. |
| `/version` | Versión del bot (`0.0.0013`). |
| `/count` | Cantidad de libros subidos a Telegram registrados en Upstash. |
| `/autor` | Hasta 30 autores aleatorios con sus libros subidos. |
| `/autor <texto>` | Filtra autores por texto (sin distinguir acentos ni mayúsculas). |
| `/ax<id>` | Libros de ese autor (`id` numérico de autor) con su `/bm<message_id>`. |
| `/bm<id>` | Copia la portada y el EPUB al chat actual (`id` = `message_id`). |

## Subir libros de prueba desde `library.db` a Upstash

Desde la carpeta del subidor (donde están `data/library.db` y `.upstash`):

```sh
python3 upload_upstash.py 10         # sube los últimos 10 EPUBs con estado='ok'
python3 upload_upstash.py 50         # sube 50
python3 upload_upstash.py 10 --all   # los 10 primeros por orden de message_id
```

Es idempotente: volver a ejecutarlo no duplica libros. Solo usa la librería estándar
de Python.

## Ejecución local (polling)

Solo para probar en local (desactiva el webhook de ese token al arrancar):

```sh
npm install
# .env debe contener TOKEN y ADMIN. Las claves de Upstash se leen de
# las variables de entorno o de ../.upstash automáticamente.
npm start
```
