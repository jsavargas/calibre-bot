/**
 * Construye o reconstruye el índice de series en Upstash Redis
 * para los comandos /serie y /se del bot.
 *
 * Esquema:
 *   series               Hash  serie_id -> {id, nombre, normalizado}
 *   series:{id}:books    Set   message_id de libros de esa serie
 *   series:all           Set   serie_id (para limpieza/reconstrucción)
 *
 * Uso (desde calibre-bot, con las mismas env vars de Upstash que el bot):
 *   node index_series.mjs
 */
import { Redis } from '@upstash/redis';

function normalize(s) {
  return String(s || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .trim();
}

function seriesIdFromName(name) {
  const norm = normalize(name);
  let h = 5381;
  for (let i = 0; i < norm.length; i += 1) {
    h = ((h << 5) + h) ^ norm.charCodeAt(i);
    h |= 0;
  }
  const id = h >>> 0;
  return id === 0 ? 1 : id;
}

const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
if (!url || !token) {
  console.error('Faltan credenciales Upstash (KV_REST_API_URL/KV_REST_API_TOKEN).');
  process.exit(1);
}
const r = new Redis({ url, token });

const mids = (await r.smembers('books:ids')).map(String);
console.log(`Libros en books:ids: ${mids.length}`);

const seriesMap = new Map();
for (let i = 0; i < mids.length; i += 500) {
  // 1 MGET por 500 libros en vez de 500 GET (Upstash factura cada comando)
  const chunk = mids.slice(i, i + 500);
  const books = await r.mget(...chunk.map((m) => `book:${m}`));
  for (let j = 0; j < books.length; j += 1) {
    const b = books[j];
    const mid = chunk[j];
    if (!b || typeof b !== 'object') continue;
    const name = String(b.serie || '').trim();
    if (!name) continue;
    const norm = normalize(name);
    const id = seriesIdFromName(name);
    if (!seriesMap.has(id)) seriesMap.set(id, { id, nombre: name, normalizado: norm, mids: [] });
    seriesMap.get(id).mids.push(mid);
  }
  if ((i + chunk.length) % 5000 === 0 || i + chunk.length === mids.length) {
    console.log(`  procesados ${i + chunk.length}/${mids.length}`);
  }
}

console.log(`Series distintas: ${seriesMap.size}`);

// Limpia índice previo (DEL agrupado: 1 comando por 500 claves)
const oldIds = (await r.smembers('series:all')) || [];
if (oldIds.length > 0) {
  const delKeys = [...oldIds.map((id) => `series:${id}:books`), 'series', 'series:all'];
  for (let i = 0; i < delKeys.length; i += 500) {
    await r.del(...delKeys.slice(i, i + 500));
  }
  console.log(`Índice previo limpiado (${oldIds.length} series).`);
}

// Sube nuevo índice en lotes (HSET multi-campo y SADD agrupado)
const entries = [...seriesMap.values()];
for (let i = 0; i < entries.length; i += 200) {
  const chunk = entries.slice(i, i + 200);
  const p = r.pipeline();
  const fields = {};
  for (const s of chunk) {
    fields[String(s.id)] = { id: s.id, nombre: s.nombre, normalizado: s.normalizado };
  }
  p.hset('series', fields);
  p.sadd('series:all', ...chunk.map((s) => String(s.id)));
  for (const s of chunk) {
    if (s.mids.length > 0) p.sadd(`series:${s.id}:books`, ...s.mids.map(String));
  }
  await p.exec();
}

console.log(`Índice de series listo: ${entries.length} series.`);
