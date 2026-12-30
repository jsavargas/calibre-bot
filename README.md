# calibre-bot

Bot de Telegram de administración para buscar y descargar los EPUBs subidos a un
grupo de Telegram, preparado para correr en **Vercel** (webhook + Postgres) y
también en local (polling + SQLite).

Es un proyecto independiente del subidor (`upload`), que se encargará de poblar la
base de datos Postgres en la nube.

## Archivos

- `bot.py`: toda la lógica del bot (autocontenido, sin módulos locales externos).
  - En Vercel: `process_webhook_update()` procesa cada `Update` recibido por HTTP.
  - En local: `python bot.py` arranca `run_polling()` como antes.
  - Base de datos: usa **Postgres** si `DATABASE_URL` (o `POSTGRES_URL`) está
    definida; si no, usa **SQLite** local (`LOCAL_DB`).
- `api/webhook.py`: endpoint serverless de Vercel (`POST /api/webhook` y
  `GET /api/webhook` como healthcheck).
- `schema.sql`: tablas Postgres que lee el bot (`books`, `autores`, `libros_autores`).
- `requirements.txt`: `python-telegram-bot` y `psycopg[binary]` (driver Postgres).
- `.env.example`: variables de entorno.

## Variables de entorno

| Variable | Obligatoria | Uso |
| --- | --- | --- |
| `tokenbot` | Sí | Token del bot de Telegram. |
| `admin` | Sí | User ID de Telegram autorizado a usar los comandos. |
| `DATABASE_URL` | Sí en Vercel | Cadena de conexión Postgres (Neon, Supabase o Vercel Postgres). También acepta `POSTGRES_URL`. |
| `WEBHOOK_SECRET` | Recomendada | Token secreto que Telegram envía en la cabecera `X-Telegram-Bot-Api-Secret-Token` para validar que los `POST` vienen de Telegram. |

Variables opcionales solo para ejecución local con SQLite:

| Variable | Default | Uso |
| --- | --- | --- |
| `LOCAL_DB` | `./data/library.db` | Ruta a la SQLite local (`library.db`). |
| `CALIBRE_DB` | `/calibre-web/metadata.db` | Ruta a `metadata.db` de Calibre para construir el índice de autores local (solo lectura). |

## Base de datos Postgres

Antes de desplegar, crea las tablas en tu base de datos Postgres ejecutando
`schema.sql` (con `psql "$DATABASE_URL" -f schema.sql` o pegándolo en el editor SQL
de Neon/Supabase).

> La parte de `upload` que poblará estas tablas en la nube se hará después. Hasta
> entonces la BD estará vacía y el bot responderá `0` libros / sin autores, pero el
> webhook y los comandos funcionan.

## Despliegue en Vercel

1. Crea una base de datos Postgres gestionada (por ejemplo **Neon** o **Supabase**) y
   ejecuta `schema.sql`.
2. En Vercel: **Add New → Project** e importa `jsavargas/calibre-bot` (no hace falta
   cambiar el Framework Preset: usa `Other`).
3. En **Settings → Environment Variables** añade:
   - `tokenbot`
   - `admin`
   - `DATABASE_URL`
   - `WEBHOOK_SECRET` (una cadena aleatoria larga, p. ej. generada con `openssl rand -hex 32`)
4. Despliega. Comprueba `https://<tu-proyecto>.vercel.app/api/webhook` en el
   navegador: debe responder JSON `{"ok": true, ...}`.
5. Registra el webhook en Telegram (sustituye valores):

   ```sh
   curl "https://api.telegram.org/bot<TOKEN>/setWebhook" \
     -d "url=https://<tu-proyecto>.vercel.app/api/webhook" \
     -d "secret_token=<WEBHOOK_SECRET>"
   ```

6. Comprueba que Telegram lo tiene registrado:

   ```sh
   curl "https://api.telegram.org/bot<TOKEN>/getWebhookInfo"
   ```

**Importante:** en Telegram un bot solo puede recibir updates por polling **o** por
webhook, no por ambos a la vez. Antes de activar el webhook en Vercel, detén el
contenedor `bot` que use `polling` con el mismo `tokenbot` (o ejecuta una vez
`deleteWebhook?drop_pending_updates=true` si estuviera activo un webhook anterior).
Si prefieres mantener el bot de Docker funcionando a la vez, crea un **segundo bot**
en `@BotFather` y usa su propio `tokenbot` en Vercel.

## Comandos

Todos requieren ser el usuario `admin`.

| Comando | Resultado |
| --- | --- |
| `/start` | Bienvenida y ayuda breve. |
| `/id` | Chat ID y user ID. |
| `/version` | Versión del bot (`0.0.0010`). |
| `/count` | Cantidad de EPUBs subidos (`estado='ok'`). |
| `/autor` | 30 autores aleatorios con libros subidos. |
| `/autor <texto>` | Filtra autores por texto (sin distinguir acentos ni mayúsculas). |
| `/ax<id>` | Libros subidos de ese autor con su `/bm<message_id>`. |
| `/bm<id>` | Copia portada y EPUB desde el grupo al chat actual con `copy_messages`. |

`/bm<id>` funciona directamente en Vercel porque `copy_messages` solo hace llamadas
a la API de Telegram (los mensajes ya están en la nube de Telegram); solo necesita
encontrar el registro del libro en Postgres.

## Ejecución local (polling + SQLite)

Para probar en local contra la `library.db` que ya genera tu servidor actual:

```sh
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
export tokenbot=<tu_token>
export admin=<tu_user_id>
export LOCAL_DB=/ruta/a/library.db
python bot.py
```
