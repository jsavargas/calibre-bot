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

`.env.example` incluye solo las dos variables que debes crear tú manualmente:

| Variable | Obligatoria | Uso |
| --- | --- | --- |
| `TOKEN` | Sí | Token del bot de Telegram. |
| `ADMIN` | Sí | User ID de Telegram autorizado a usar los comandos. |

Además, para leer la base de datos Postgres en la nube, el bot lee `DATABASE_URL` (o
`POSTGRES_URL`). Si conectas una integración de Postgres desde Vercel/Neon, Vercel
suele inyectarla automáticamente; si la creas tú en otro proveedor, añade
`DATABASE_URL` en Vercel con la cadena de conexión.

`WEBHOOK_SECRET` es **opcional** (no va en `.env.example`). Sirve para que Telegram
envíe una contraseña compartida en cada petición y el bot descarte `POST` falsos que
no vengan de los servidores de Telegram. Si no la defines, el webhook funciona igual.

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
3. En **Settings → Environment Variables** añade `TOKEN` y `ADMIN` (y comprueba que
   esté disponible `DATABASE_URL` o `POSTGRES_URL` de tu base de datos). Si además
   quieres activar `WEBHOOK_SECRET`, crea esa variable también con una cadena
   aleatoria larga (por ejemplo `openssl rand -hex 32`).
4. Despliega. Comprueba `https://<tu-proyecto>.vercel.app/api/webhook` en el
   navegador: debe responder JSON `{"ok": true, ...}`.
5. Registra el webhook en Telegram (sustituye valores):

   ```sh
   # Sin WEBHOOK_SECRET:
   curl "https://api.telegram.org/bot<TOKEN>/setWebhook" \
     -d "url=https://<tu-proyecto>.vercel.app/api/webhook"

   # Con WEBHOOK_SECRET (usa el mismo valor en ambos sitios):
   # curl "https://api.telegram.org/bot<TOKEN>/setWebhook" \
   #   -d "url=https://<tu-proyecto>.vercel.app/api/webhook" \
   #   -d "secret_token=<WEBHOOK_SECRET>"
   ```

6. Comprueba que Telegram lo tiene registrado:

   ```sh
   curl "https://api.telegram.org/bot<TOKEN>/getWebhookInfo"
   ```

**Importante:** en Telegram un bot solo puede recibir updates por polling **o** por
webhook, no por ambos a la vez. Antes de activar el webhook en Vercel, detén el
contenedor `bot` que use `polling` con el mismo `TOKEN` (o ejecuta una vez
`deleteWebhook?drop_pending_updates=true` si estuviera activo un webhook anterior).
Si prefieres mantener el bot de Docker funcionando a la vez, crea un **segundo bot**
en `@BotFather` y usa su propio `TOKEN` en Vercel.

## Comandos

Todos requieren ser el usuario `admin`.

| Comando | Resultado |
| --- | --- |
| `/start` | Bienvenida y ayuda breve. |
| `/id` | Chat ID y user ID. |
| `/version` | Versión del bot (`0.0.0011`). |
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
export TOKEN=<tu_token>
export ADMIN=<tu_user_id>
export LOCAL_DB=/ruta/a/library.db
python bot.py
```
