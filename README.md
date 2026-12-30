# calibre-bot

Bot de Telegram de administración para buscar y descargar los EPUBs subidos a un
grupo de Telegram, escrito en **Node.js** y preparado para correr en **Vercel**
(webhook serverless + Postgres). También puede ejecutarse en local por polling.

Es un proyecto independiente del subidor (`upload`, en Python), que se encargará
de poblar la base de datos Postgres en la nube más adelante.

## Archivos

- `bot.js`: toda la lógica del bot (comandos, Postgres y llamadas HTTP a la API de
  Telegram, sin frameworks de bot externos). Usa `fetch` nativo de Node.js.
- `api/webhook.js`: función serverless nativa de Vercel. Vercel la publica
  automáticamente en `https://<tu-proyecto>.vercel.app/api/webhook`:
  - `POST`: recibe los updates de Telegram (valida `WEBHOOK_SECRET` si existe).
  - `GET`: healthcheck JSON (`{"ok": true, ...}`).
- `index.js`: arranque local por polling (`npm start`), solo para desarrollo.
- `package.json`: define `"type": "module"`, Node `24.x` y la única dependencia (`pg`).
- `vercel.json` y `public/index.html`: hacen que Vercel publique como estático solo
  lo de `public/`, evitando que `bot.js` o `schema.sql` se sirvan como archivos públicos.
- `schema.sql`: tablas Postgres que lee el bot (`books`, `autores`, `libros_autores`).
- `.env.example`: variables de entorno (`TOKEN` y `ADMIN`).

## Variables de entorno

Las dos variables de `.env.example` que creas tú son:

| Variable | Obligatoria | Uso |
| --- | --- | --- |
| `TOKEN` | Sí | Token del bot de Telegram (`@BotFather`). |
| `ADMIN` | Sí | User ID numérico de Telegram autorizado a usar los comandos. |

Además:

- **`DATABASE_URL` (o `POSTGRES_URL`)**: cadena de conexión Postgres. Si conectas
  Neon/Supabase desde el Marketplace de Vercel, Vercel suele inyectarla
  automáticamente (`DATABASE_URL` o `POSTGRES_URL`); si no, créala a mano en
  **Settings → Environment Variables**.
- **`WEBHOOK_SECRET`** (opcional, recomendada): contraseña compartida con Telegram.
  El webhook rechaza con `401` cualquier `POST` que no traiga la cabecera
  `X-Telegram-Bot-Api-Secret-Token` con ese valor.

## Base de datos Postgres

Ejecuta `schema.sql` una vez en tu base de datos Postgres (con `psql "$DATABASE_URL" -f schema.sql`
o pegándolo en el SQL Editor de Neon/Supabase).

> La parte de `upload` que poblará estas tablas en la nube se hará después. Hasta
> entonces, las consultas (`/count`, `/autor`, `/ax`, `/bm`) funcionarán pero verán
> la BD vacía.

## Despliegue en Vercel

No necesita `pyproject.toml` ni `requirements.txt`: al no haber archivos Python en
este repo, Vercel compila `api/webhook.js` directamente con su runtime de Node.js
(`nodejs24.x`). Está comprobado con `vercel build` de Vercel CLI `69.10.0`.

1. En Vercel: **Add New → Project** e importa `jsavargas/calibre-bot`.
   - **Framework Preset**: `Other` (o `Node.js`).
   - **Root Directory**: `.` (la raíz de este repo).
2. En **Settings → Environment Variables** (marca **Production**) comprueba que
   estén creadas:
   - `TOKEN`
   - `ADMIN`
   - `DATABASE_URL` (o `POSTGRES_URL` si te la creó la integración)
   - `WEBHOOK_SECRET` (si la vas a usar)
3. Despliega (si acabas de añadir variables, haz **Redeploy** tras guardarlas).
   Abre `https://<tu-proyecto>.vercel.app/api/webhook` en el navegador: debe
   responder JSON `{"ok":true,"service":"calibre-bot","version":"0.0.0012"}`.
4. Registra el webhook en Telegram (sustituye `<TOKEN>` y `<TU-PROYECTO>`):

   ```sh
   # Con WEBHOOK_SECRET (recomendado):
   curl "https://api.telegram.org/bot<TOKEN>/setWebhook" \
     -d "url=https://<TU-PROYECTO>.vercel.app/api/webhook" \
     -d "secret_token=<WEBHOOK_SECRET>"

   # Sin WEBHOOK_SECRET (si no creaste esa variable en Vercel):
   # curl "https://api.telegram.org/bot<TOKEN>/setWebhook" \
   #   -d "url=https://<TU-PROYECTO>.vercel.app/api/webhook"
   ```

5. Comprueba que quedó registrado:

   ```sh
   curl "https://api.telegram.org/bot<TOKEN>/getWebhookInfo"
   ```

**Importante:** un bot de Telegram solo recibe mensajes por **polling** o por
**webhook**, nunca por ambos a la vez con el mismo token. Si tienes un contenedor
Docker antiguo haciendo polling con el mismo `TOKEN`, detenlo antes de activar el
webhook, o crea un segundo bot en `@BotFather` para probar Vercel en paralelo.

## Comandos

Todos requieren ser el usuario `ADMIN`.

| Comando | Resultado |
| --- | --- |
| `/start` | Bienvenida y ayuda breve. |
| `/id` | Chat ID y user ID. |
| `/version` | Versión del bot (`0.0.0012`). |
| `/count` | Cantidad de EPUBs subidos (`estado='ok'`). |
| `/autor` | 30 autores aleatorios con libros subidos. |
| `/autor <texto>` | Filtra autores por texto (sin distinguir acentos ni mayúsculas). |
| `/ax<id>` | Libros subidos de ese autor con su `/bm<message_id>`. |
| `/bm<id>` | Copia portada y EPUB desde el grupo al chat actual. |

`/bm<id>` funciona directamente en Vercel porque solo hace llamadas a la API de
Telegram (`copyMessage` sobre mensajes que ya están en la nube de Telegram) y
consulta el registro del libro en Postgres.

## Ejecución local (polling)

Solo para probar desde tu ordenador (detiene el webhook de ese token al arrancar):

```sh
npm install
# Rellena calibre-bot/.env con TOKEN, ADMIN y DATABASE_URL
npm start
```
