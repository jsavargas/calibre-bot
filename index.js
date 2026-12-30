import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BOT_VERSION, callTelegram, closeDb, getAdminId, getToken, handleUpdate, pgDsn } from './bot.js';

function loadDotEnv() {
  const envPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '.env');
  if (!fs.existsSync(envPath)) return;
  for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const eq = line.indexOf('=');
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && !(key in process.env)) process.env[key] = value;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function main() {
  loadDotEnv();
  getToken();
  getAdminId();
  if (!pgDsn()) {
    throw new Error('Define DATABASE_URL (o POSTGRES_URL) en .env para que el bot pueda leer los libros.');
  }

  // En polling no puede haber webhook activo para el mismo token.
  await callTelegram('deleteWebhook', { drop_pending_updates: false });
  console.log(`bot iniciado en modo polling version=${BOT_VERSION}`);

  let offset = 0;
  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  while (!stopping) {
    try {
      const updates = await callTelegram('getUpdates', {
        offset,
        timeout: 30,
        allowed_updates: ['message'],
      });
      for (const upd of updates) {
        offset = upd.update_id + 1;
        try {
          await handleUpdate(upd);
        } catch (err) {
          console.error('error procesando update:', err?.message || err);
        }
      }
    } catch (err) {
      console.error('error en polling:', err?.message || err);
      await sleep(3000);
    }
  }

  await closeDb();
  console.log('bot detenido');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('fallo al iniciar:', err?.message || err);
    process.exit(1);
  });
}
