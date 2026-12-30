import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BOT_VERSION, callTelegram, getAdminId, getToken, handleUpdate, redisConfigured } from '../bot.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, '..');

function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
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

function loadLocalEnv() {
  // Solo TOKEN y ADMIN (más WEBHOOK_SECRET opcional si alguien lo usa).
  parseEnvFile(path.join(ROOT_DIR, '.env'));
  // Para desarrollo local, reutiliza las credenciales de Upstash del uploader
  // situado en la carpeta superior (../.upstash) sin necesidad de copiarlas a .env.
  if (!process.env.KV_REST_API_URL && !process.env.UPSTASH_REDIS_REST_URL) {
    parseEnvFile(path.join(ROOT_DIR, '..', '.upstash'));
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function main() {
  loadLocalEnv();
  getToken();
  getAdminId();
  if (!redisConfigured()) {
    throw new Error('Faltan credenciales de Upstash (KV_REST_API_URL y KV_REST_API_TOKEN en entorno o ../.upstash).');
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

  console.log('bot detenido');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('fallo al iniciar:', err?.message || err);
    process.exit(1);
  });
}
