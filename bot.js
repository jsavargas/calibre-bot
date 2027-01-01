import { Redis } from '@upstash/redis';

export const BOT_VERSION = '1.0.5';
export const AUTHOR_LIMIT = 30;
export const MAX_REPLY_CHARS = 3800;

let redis = null;
let botInfoPromise = null;

export const WELCOME_MESSAGE =
  '👋 ¡Hola! Bienvenido al bot de gestión de libros 📚\n\n' +
  'Soy tu asistente personal para organizar y descubrir libros electrónicos\n' +
  'desde Telegram.\n\n' +
  '📖 Biblioteca de +88,000 libros en formato EPUB.\n\n' +
  '🔹 Comandos principales:\n' +
  '• /help — Ayuda y comandos\n' +
  '• /id — Chat ID y User ID\n' +
  '• /version — Versión del bot\n' +
  '• /count — Cuenta de EPUBs subidos\n' +
  '• /autor <nombre> — Busca por autor\n' +
  '• /title <título> — Busca por título\n' +
  '• /all <texto> — Busca por título o autor\n' +
  '• /bm<id> — Descarga portada y EPUB\n\n' +
  '📚 Series: /serie <nombre> /se <id>\n\n' +
  '🛡️ Admin: /addgroup /delgroup /diag /events\n\n' +
  '💡 Tip: Usa /autor y /title para buscar rápido.\n\n' +
  '¡Explora y disfruta de tus libros!';

// ---------------------------------------------------------------------------
// Logging estructurado (1 línea JSON por evento, ideal para Vercel -> Logs)
// Nunca registra TOKEN, WEBHOOK_SECRET ni tokens de Redis.
// ---------------------------------------------------------------------------

function cleanFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

const EVENTS_KEY = 'bot:events';
const EVENTS_MAX = 200;
const SKIP_REDIS_EVENTS = new Set([
  'webhook_healthcheck',
  'webhook_post_received',
  'webhook_done',
  'bm_start',
]);
const pendingEventWrites = new Set();

function shortValue(v, max = 90) {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'object') return undefined;
  const s = String(v);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function queueEventRecord(entry) {
  if (!redisConfigured()) return;
  const p = (async () => {
    try {
      const r = getRedis();
      const p2 = r.pipeline();
      p2.lpush(EVENTS_KEY, JSON.stringify(entry));
      p2.ltrim(EVENTS_KEY, 0, EVENTS_MAX - 1);
      await p2.exec();
    } catch {
      // Nunca dejar que el log histórico rompa el bot
    }
  })();
  pendingEventWrites.add(p);
  p.finally(() => pendingEventWrites.delete(p));
}

async function flushEventWrites() {
  if (pendingEventWrites.size === 0) return;
  await Promise.race([
    Promise.allSettled([...pendingEventWrites]),
    new Promise((resolve) => setTimeout(resolve, 3500)),
  ]);
}

function buildEventEntry(level, event, fields, err = null) {
  const entry = {
    t: new Date().toISOString().slice(11, 19),
    level,
    event,
  };
  for (const [k, v] of Object.entries(cleanFields(fields))) {
    if (['stack', 'parameters', 'error_name'].includes(k)) continue;
    const sv = shortValue(v);
    if (sv !== undefined) entry[k] = sv;
  }
  if (err) {
    entry.error = shortValue(err && err.message ? err.message : String(err), 140);
  }
  return entry;
}

export function logInfo(event, fields = {}) {
  const clean = cleanFields(fields);
  console.log(JSON.stringify({ level: 'info', event, ...clean }));
  if (!SKIP_REDIS_EVENTS.has(event)) {
    queueEventRecord(buildEventEntry('info', event, clean));
  }
}

export function logError(event, fields = {}, err = null) {
  const payload = { level: 'error', event, ...cleanFields(fields) };
  if (err) {
    payload.error = err && err.message ? String(err.message) : String(err);
    if (err && err.name && err.name !== 'Error') payload.error_name = err.name;
    if (err && err.stack) {
      payload.stack = String(err.stack)
        .split('\n')
        .slice(1, 5)
        .map((s) => s.trim())
        .join(' <- ');
    }
  }
  console.error(JSON.stringify(payload));
  if (!SKIP_REDIS_EVENTS.has(event)) {
    queueEventRecord(buildEventEntry('error', event, payload, err));
  }
}

function formatEventLine(e) {
  if (!e || typeof e !== 'object') return String(e).slice(0, 120);
  const base = `${e.t || ''} ${e.event || ''}`;
  const parts = [];
  if (e.command || e.action) parts.push(`cmd=${e.command || e.action}`);
  if (e.step) parts.push(`paso=${e.step}`);
  if (e.chat_id !== undefined) parts.push(`chat=${e.chat_id}${e.chat_title ? ` (${shortValue(e.chat_title, 20)})` : ''}`);
  if (e.user_id !== undefined) parts.push(`user=${e.user_id}`);
  if (e.via) parts.push(`via=${e.via}`);
  if (e.msg) parts.push(`msg="${e.msg}"`);
  if (e.reason) parts.push(`reason=${e.reason}`);
  if (e.description) parts.push(`TG: ${e.description}`);
  if (e.error) parts.push(`err: ${e.error}`);
  if (e.text) parts.push(`"${e.text}"`);
  if (e.from_status || e.to_status) parts.push(`${e.from_status}→${e.to_status}`);
  if (e.was_new !== undefined) parts.push(`nuevo=${e.was_new}`);
  if (e.detail !== undefined) parts.push(`→ ${e.detail}`);
  if (e.total !== undefined) parts.push(`total=${e.total}`);
  if (e.shown !== undefined) parts.push(`autores=${e.shown}`);
  return `${base} | ${parts.join(' ')}`.slice(0, 300);
}

export async function getRecentEvents(limit = 18) {
  try {
    const raw = await getRedis().lrange(EVENTS_KEY, 0, limit - 1);
    const items = (raw || [])
      .map((x) => {
        try {
          return typeof x === 'string' ? JSON.parse(x) : x;
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    return items.reverse(); // orden cronológico (más antiguo arriba)
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Configuración y Upstash Redis (HTTP REST, ideal para serverless)
// ---------------------------------------------------------------------------

export function getAdminId() {
  const value = process.env.ADMIN;
  if (!value || !/^\d+$/.test(value.trim())) {
    throw new Error('La variable de entorno ADMIN no está definida o no es numérica');
  }
  return Number(value.trim());
}

export function getToken() {
  const token = process.env.TOKEN;
  if (!token) {
    throw new Error('La variable de entorno TOKEN no está definida');
  }
  return token;
}

function redisCredentials() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  return { url, token };
}

export function redisConfigured() {
  const { url, token } = redisCredentials();
  return Boolean(url && token);
}

export function getRedis() {
  if (!redis) {
    const { url, token } = redisCredentials();
    if (!url || !token) {
      throw new Error('Faltan KV_REST_API_URL / KV_REST_API_TOKEN de Upstash Redis');
    }
    redis = new Redis({ url, token });
  }
  return redis;
}

// ---------------------------------------------------------------------------
// API de Telegram (HTTP directo, sin dependencias externas)
// ---------------------------------------------------------------------------

export async function callTelegram(method, payload) {
  const token = getToken();
  const ctx = {
    method,
    chat_id: payload?.chat_id,
    from_chat_id: payload?.from_chat_id,
    message_id: payload?.message_id,
  };
  const started = Date.now();

  let resp;
  try {
    resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(25_000),
    });
  } catch (err) {
    logError('telegram_network_error', { ...ctx, duration_ms: Date.now() - started }, err);
    throw err;
  }

  const data = await resp.json().catch(() => null);
  if (!resp.ok || !data || data.ok !== true) {
    const desc = data?.description || `HTTP ${resp.status}`;
    const retryAfter = Number(data?.parameters?.retry_after || 0) || null;
    logError('telegram_api_error', {
      ...ctx,
      duration_ms: Date.now() - started,
      http_status: resp.status,
      telegram_error_code: data?.error_code,
      description: desc,
      parameters: data?.parameters || undefined,
    });
    const err = new Error(`Telegram ${method}: ${desc}`);
    err.errorCode = data?.error_code || resp.status;
    err.retryAfter = retryAfter;
    throw err;
  }
  return data.result;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getRetryAfterSeconds(err) {
  if (err && Number(err.retryAfter) > 0) return Number(err.retryAfter);
  const m = /retry after (\d+)/i.exec(err?.message || '');
  return m ? Number(m[1]) : null;
}

/**
 * Llama a Telegram y reintenta ante fallos transitorios:
 * - 429 (Too Many Requests / retry after N): espera N+1 s y reintenta.
 * - Error de red/timeout (fetch failed, sin errorCode de Telegram): espera 1 s y reintenta.
 * Si la espera superaría deadlineMs (presupuesto de tiempo de la función serverless),
 * aborta con err.deadlineExceeded = true para que el lote termine limpio.
 */
async function callTelegramWithRetry(method, payload, opts = {}) {
  const { command = 'telegram', maxRetries = 3, deadlineMs = null } = opts;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await callTelegram(method, payload);
    } catch (err) {
      const retryAfter = getRetryAfterSeconds(err);
      const isRateLimit = err?.errorCode === 429 || retryAfter !== null;
      const isNetworkError = !isRateLimit && err?.errorCode === undefined;
      const shouldRetry = (isRateLimit || isNetworkError) && attempt < maxRetries;
      if (!shouldRetry) throw err;

      const waitSec = isRateLimit ? Math.min(Math.max(retryAfter || 3, 1) + 1, 65) : 1;
      const waitMs = waitSec * 1000;
      if (deadlineMs !== null && Date.now() + waitMs > deadlineMs) {
        err.deadlineExceeded = true;
        throw err;
      }

      stepLog(command, isRateLimit ? 'telegram_rate_limit_wait' : 'telegram_retry_wait', {
        chat_id: payload?.chat_id,
        method,
        retry_after: waitSec,
        intento: `${attempt + 1}/${maxRetries}`,
        reason: isRateLimit ? 'rate_limit' : 'network_error',
      });
      await sleep(waitMs);
    }
  }
}

export function sendMessage(chatId, text, opts = {}) {
  const payload = { chat_id: chatId, text };
  if (opts.reply_to_message_id) payload.reply_to_message_id = opts.reply_to_message_id;
  return callTelegramWithRetry('sendMessage', payload, opts);
}

function copyMessage(targetChatId, fromChatId, messageId, opts = {}) {
  return callTelegramWithRetry(
    'copyMessage',
    {
      chat_id: targetChatId,
      from_chat_id: fromChatId,
      message_id: messageId,
    },
    opts
  );
}

/**
 * Ritmo de envío por chat para evitar el límite de ~20 mensajes/minuto en grupos:
 * - Grupo/supergrupo (chat_id < 0): 1 mensaje cada ~3,15 s (cada libro = portada + EPUB = 2 mensajes -> ~6,3 s/libro).
 * - Privado: 1 mensaje cada ~0,55 s.
 */
function createChatPacer(chatId) {
  const isGroup = Number(chatId) < 0;
  const minGapMs = isGroup ? 3150 : 550;
  let nextAllowedAt = 0;
  return {
    minGapMs,
    async waitTurn() {
      const now = Date.now();
      if (nextAllowedAt > now) {
        await sleep(nextAllowedAt - now);
      }
      nextAllowedAt = Math.max(Date.now(), nextAllowedAt) + minGapMs;
    },
  };
}

// ---------------------------------------------------------------------------
// Consultas a Upstash Redis y normalización
//
// Estructura de claves (la escribe upload):
//   books:ids                  Set de message_id con estado='ok'
//   book:{message_id}          JSON del libro (calibre_id, titulo, chat_id, ...)
//   authors                    Hash campo author_id -> { id, nombre, normalizado }
//   author:{author_id}:books   Set de message_id de ese autor (estado='ok')
//   allowed_groups             Set de chat_id de grupos autorizados con /addgroup
// ---------------------------------------------------------------------------

export function normalizeAuthor(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();
}

const ALLOWED_GROUPS_KEY = 'allowed_groups';

export async function isAllowedGroup(chatId) {
  const result = await getRedis().sismember(ALLOWED_GROUPS_KEY, String(chatId));
  return Number(result) === 1;
}

export async function countEpubs() {
  const total = await getRedis().scard('books:ids');
  return Number(total || 0);
}

export async function findBookByMessageId(messageId) {
  const r = await getRedis().get(`book:${messageId}`);
  if (!r || typeof r !== 'object') return null;
  return {
    chatId: r.chat_id !== null && r.chat_id !== undefined ? Number(r.chat_id) : null,
    messageId: r.message_id !== null && r.message_id !== undefined ? Number(r.message_id) : null,
    coverMessageId: r.cover_message_id !== null && r.cover_message_id !== undefined ? Number(r.cover_message_id) : null,
    titulo: r.titulo,
  };
}

async function attachAuthorTotals(authors) {
  if (authors.length === 0) return [];
  const missing = authors.filter((a) => a && a.total === undefined);
  const counts = missing.length > 0
    ? await (async () => {
      const p = getRedis().pipeline();
      for (const a of missing) p.scard(`author:${a.id}:books`);
      return p.exec();
    })()
    : [];
  const byId = new Map(missing.map((a, i) => [Number(a.id), Number(counts[i] || 0)]));
  return authors.map((a) => ({
    id: Number(a.id),
    nombre: a.nombre,
    normalizado: a.normalizado,
    total: a.total !== undefined ? Number(a.total || 0) : (byId.get(Number(a.id)) ?? 0),
  }));
}

export async function listAuthors(query = null, limit = AUTHOR_LIMIT) {
  const r = getRedis();
  let selected = [];

  if (query) {
    const tokens = [...new Set(normalizeAuthor(query).match(/[\p{L}\p{N}_]+/gu) || [])].sort();
    if (tokens.length === 0) return [];
    const all = (await r.hgetall('authors')) || {};
    selected = Object.values(all)
      .filter((a) => a && typeof a === 'object' && tokens.every((t) => String(a.normalizado || '').includes(t)))
      .sort((a, b) => (a.normalizado < b.normalizado ? -1 : a.normalizado > b.normalizado ? 1 : 0))
      .slice(0, limit);
    logInfo('authors_filter_detail', { tokens: tokens.length, hash_fields: Object.keys(all).length });
  } else {
    const fields = await r.hrandfield('authors', limit);
    const list = Array.isArray(fields) ? fields : fields ? [fields] : [];
    if (list.length > 0) {
      // 1 HMGET en vez de 30 HGET (1 comando vs 30)
      const results = await r.hmget('authors', ...list.map(String));
      const arr = Array.isArray(results) ? results : list.map((_, i) => results?.[i]);
      selected = arr
        .filter((a) => a && typeof a === 'object')
        .sort((a, b) => (a.normalizado < b.normalizado ? -1 : a.normalizado > b.normalizado ? 1 : 0));
    }
  }

  return attachAuthorTotals(selected);
}

export async function authorBooks(authorId) {
  const r = getRedis();
  const author = await r.hget('authors', String(authorId));
  if (!author || typeof author !== 'object') return { name: null, books: [] };

  const mids = await r.smembers(`author:${authorId}:books`);
  if (!mids || mids.length === 0) return { name: author.nombre, books: [] };

  const raw = await r.mget(mids.map((m) => `book:${m}`));
  const books = raw
    .filter((b) => b && typeof b === 'object')
    .map((b) => ({
      calibreId: Number(b.calibre_id),
      titulo: b.titulo,
      serie: b.serie,
      fecha: b.fecha,
      messageId: b.message_id !== null && b.message_id !== undefined ? Number(b.message_id) : null,
    }));

  books.sort((a, b) => {
    const na = normalizeAuthor(a.titulo || '');
    const nb = normalizeAuthor(b.titulo || '');
    if (na < nb) return -1;
    if (na > nb) return 1;
    return a.calibreId - b.calibreId;
  });
  return { name: author.nombre, books };
}

// ---------------------------------------------------------------------------
// Series (índice en Upstash: Hash `series` + Set `series:{id}:books`)
// ---------------------------------------------------------------------------

export function seriesIdFromName(name) {
  const norm = normalizeAuthor(name).trim();
  let h = 5381;
  for (let i = 0; i < norm.length; i += 1) {
    h = ((h << 5) + h) ^ norm.charCodeAt(i);
    h |= 0;
  }
  const id = h >>> 0;
  return id === 0 ? 1 : id;
}

async function attachSeriesTotals(series) {
  if (series.length === 0) return [];
  const missing = series.filter((s) => s && s.total === undefined);
  const counts = missing.length > 0
    ? await (async () => {
      const p = getRedis().pipeline();
      for (const s of missing) p.scard(`series:${s.id}:books`);
      return p.exec();
    })()
    : [];
  const byId = new Map(missing.map((s, i) => [Number(s.id), Number(counts[i] || 0)]));
  return series.map((s) => ({
    id: Number(s.id),
    nombre: s.nombre,
    normalizado: s.normalizado,
    total: s.total !== undefined ? Number(s.total || 0) : (byId.get(Number(s.id)) ?? 0),
  }));
}

export async function listSeries(query = null, limit = AUTHOR_LIMIT) {
  const r = getRedis();
  let selected = [];

  if (query) {
    const tokens = [...new Set(normalizeAuthor(query).match(/[\p{L}\p{N}_]+/gu) || [])].sort();
    if (tokens.length === 0) return [];
    const all = (await r.hgetall('series')) || {};
    selected = Object.values(all)
      .filter((s) => s && typeof s === 'object' && tokens.every((t) => String(s.normalizado || '').includes(t)))
      .sort((a, b) => (a.normalizado < b.normalizado ? -1 : a.normalizado > b.normalizado ? 1 : 0))
      .slice(0, limit);
  } else {
    const fields = await r.hrandfield('series', limit);
    const list = Array.isArray(fields) ? fields : fields ? [fields] : [];
    if (list.length > 0) {
      // 1 HMGET en vez de 30 HGET (1 comando vs 30)
      const results = await r.hmget('series', ...list.map(String));
      const arr = Array.isArray(results) ? results : list.map((_, i) => results?.[i]);
      selected = arr
        .filter((s) => s && typeof s === 'object')
        .sort((a, b) => (a.normalizado < b.normalizado ? -1 : a.normalizado > b.normalizado ? 1 : 0));
    }
  }

  return attachSeriesTotals(selected);
}

export async function seriesBooks(seriesId) {
  const r = getRedis();
  const serie = await r.hget('series', String(seriesId));
  if (!serie || typeof serie !== 'object') return { name: null, books: [] };

  const mids = await r.smembers(`series:${seriesId}:books`);
  if (!mids || mids.length === 0) return { name: serie.nombre, books: [] };

  const raw = await r.mget(mids.map((m) => `book:${m}`));
  const books = raw
    .filter((b) => b && typeof b === 'object')
    .map((b) => {
      const idx = Number(b.series_index);
      return {
        calibreId: Number(b.calibre_id),
        titulo: b.titulo,
        autor: b.autor,
        serie: b.serie,
        seriesIndex: Number.isFinite(idx) && idx > 0 ? idx : null,
        fecha: b.fecha,
        messageId: b.message_id !== null && b.message_id !== undefined ? Number(b.message_id) : null,
      };
    });

  books.sort((a, b) => {
    if (a.seriesIndex !== null || b.seriesIndex !== null) {
      if (a.seriesIndex === null) return 1;
      if (b.seriesIndex === null) return -1;
      if (a.seriesIndex !== b.seriesIndex) return a.seriesIndex - b.seriesIndex;
    }
    const na = normalizeAuthor(a.titulo || '');
    const nb = normalizeAuthor(b.titulo || '');
    if (na < nb) return -1;
    if (na > nb) return 1;
    return a.calibreId - b.calibreId;
  });
  return { name: serie.nombre, books };
}

export function formatSeriesList(header, series) {
  let text = header;
  for (let i = 0; i < series.length; i += 1) {
    const s = series[i];
    const candidate = `\n[${i + 1}] 📚 ${s.nombre} (${s.total}) /se${s.id}`;
    if (text.length + candidate.length > MAX_REPLY_CHARS) {
      text += '\n... (recortado)';
      break;
    }
    text += candidate;
  }
  return text;
}

export function formatSeriesBooks(seriesId, name, books) {
  let text = `📚 Serie: ${name}\n`;
  for (let i = 0; i < books.length; i += 1) {
    const book = books[i];
    const titulo = book.titulo || '(sin título)';
    const autor = book.autor ? ` - ${book.autor}` : '';
    const idx = book.seriesIndex !== null && book.seriesIndex !== undefined ? `#${book.seriesIndex} ` : '';
    const candidate = `\n[${i + 1}] 📚 ${idx}${titulo}${autor} /bm${book.messageId}`;
    if (text.length + candidate.length > MAX_REPLY_CHARS) {
      text += '\n... (recortado)';
      break;
    }
    text += candidate;
  }
  return text;
}

export const TITLE_WORD_PREFIX = 'title:w:';
export const TITLE_WORDS_ALL_KEY = 'title:words:all';
const SEARCH_BOOKS_LIMIT = 30;
const TITLE_MAX_CANDIDATES = 900;

export function normalizeTitleSearch(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();
}

export function titleTokens(value) {
  return [...new Set(normalizeTitleSearch(value).match(/[a-z0-9]+/g) || [])];
}

async function fetchBooksByMessageIds(mids) {
  const uniqueIds = [...new Set((mids || []).map((m) => String(m)).filter(Boolean))];
  if (uniqueIds.length === 0) return [];
  const raw = await getRedis().mget(...uniqueIds.map((id) => `book:${id}`));
  const out = [];
  for (const b of raw || []) {
    if (b && typeof b === 'object' && b.message_id !== null && b.message_id !== undefined) {
      out.push({
        messageId: Number(b.message_id),
        titulo: b.titulo || '(sin título)',
        tituloNorm: normalizeTitleSearch(b.titulo || ''),
        autor: b.autor || '',
        calibreId: b.calibre_id !== null && b.calibre_id !== undefined ? Number(b.calibre_id) : 0,
      });
    }
  }
  return out;
}

function sampleArray(arr, max) {
  if (!arr || arr.length <= max) return arr || [];
  const copy = [...arr];
  for (let i = 0; i < max; i += 1) {
    const j = i + Math.floor(Math.random() * (copy.length - i));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, max);
}

async function randomBooks(limit) {
  const r = getRedis();
  const res = await r.srandmember('books:ids', limit);
  const list = Array.isArray(res) ? res : res !== null && res !== undefined ? [res] : [];
  return fetchBooksByMessageIds(list);
}

/**
 * Candidatos de libros por título usando el índice invertido `title:w:{palabra}`:
 * - Palabras exactas indexadas: SINTER de los 2 Sets más selectivos.
 * - Si ninguna palabra está como token exacto (búsqueda parcial ej. "lise"): SCAN por prefijo.
 * Luego verifica en memoria que el título contiene todos los tokens del query.
 */
export async function findTitleCandidates(query, maxCandidates = TITLE_MAX_CANDIDATES) {
  const q = String(query || '').trim();
  const normQ = normalizeTitleSearch(q).replace(/\s+/g, ' ').trim();
  const tokens = titleTokens(q);
  if (!normQ || tokens.length === 0) return randomBooks(maxCandidates);

  const r = getRedis();
  const p = r.pipeline();
  for (const t of tokens) p.scard(`${TITLE_WORD_PREFIX}${t}`);
  const counts = await p.exec();
  const present = tokens
    .map((t, i) => ({ t, count: Number(counts[i] || 0) }))
    .filter((x) => x.count > 0)
    .sort((a, b) => a.count - b.count);

  let ids = [];
  if (present.length > 0) {
    if (present.length === 1 && present[0].count > 15000) {
      ids = await r.srandmember(`${TITLE_WORD_PREFIX}${present[0].t}`, maxCandidates * 3);
      ids = Array.isArray(ids) ? ids : [];
    } else if (present.length >= 2) {
      const keys2 = present.slice(0, 2).map((x) => `${TITLE_WORD_PREFIX}${x.t}`);
      const inter = await r.sinter(...keys2);
      ids = Array.isArray(inter) ? inter : [];
    } else {
      const members = await r.smembers(`${TITLE_WORD_PREFIX}${present[0].t}`);
      ids = Array.isArray(members) ? members : [];
    }
  } else {
    // Fallback por prefijo de palabra (p. ej. /title lise encuentra "lisey")
    const longest = [...tokens].sort((a, b) => b.length - a.length)[0];
    if (longest && longest.length >= 3) {
      const matchedKeys = [];
      let cursor = '0';
      for (let i = 0; i < 8; i += 1) {
        const res = await r.scan(cursor, { match: `${TITLE_WORD_PREFIX}${longest}*`, count: 500 });
        const nextCursor = Array.isArray(res) ? res[0] : res?.cursor;
        const batch = (Array.isArray(res) ? res[1] : res?.keys) || [];
        matchedKeys.push(...batch.filter((k) => k !== TITLE_WORDS_ALL_KEY));
        cursor = String(nextCursor ?? '0');
        if (cursor === '0' || matchedKeys.length >= 15) break;
      }
      if (matchedKeys.length === 1) {
        ids = await r.smembers(matchedKeys[0]);
        ids = Array.isArray(ids) ? ids : [];
      } else if (matchedKeys.length > 1) {
        const uni = await r.sunion(...matchedKeys);
        ids = Array.isArray(uni) ? uni : [];
      }
    }
  }

  const sampleIds = sampleArray(ids, maxCandidates);
  const books = await fetchBooksByMessageIds(sampleIds);
  return books
    .filter((b) => tokens.every((t) => b.tituloNorm.includes(t)))
    .map((b) => ({ ...b, exactPhrase: normQ.length > 0 && b.tituloNorm.includes(normQ) }));
}

function sortByTitleThenAuthor(a, b) {
  if (a.exactPhrase !== b.exactPhrase) return a.exactPhrase ? -1 : 1;
  if (a.tituloNorm < b.tituloNorm) return -1;
  if (a.tituloNorm > b.tituloNorm) return 1;
  return a.messageId - b.messageId;
}

export async function searchBooksByTitle(query, limit = SEARCH_BOOKS_LIMIT) {
  const candidates = await findTitleCandidates(query, TITLE_MAX_CANDIDATES);
  return candidates.sort(sortByTitleThenAuthor).slice(0, limit);
}

export async function searchBooksAll(query, limit = SEARCH_BOOKS_LIMIT) {
  const q = String(query || '').trim();
  if (!q) return randomBooks(limit);

  const tokens = titleTokens(q);
  const normQ = normalizeTitleSearch(q).replace(/\s+/g, ' ').trim();
  const r = getRedis();

  const titlePart = findTitleCandidates(q, TITLE_MAX_CANDIDATES).then((list) => list.slice(0, 120));

  const authorPart = (async () => {
    if (tokens.length === 0) return [];
    // Tokens con contenido (longitud >= 3) para no emparejar cualquier apellido por "la" o "de"
    const authorTokens = tokens.filter((t) => t.length >= 3);
    const filterTokens = authorTokens.length > 0 ? authorTokens : tokens;
    const all = (await r.hgetall('authors')) || {};
    const matchedAuthors = Object.values(all)
      .filter((a) => a && typeof a === 'object' && filterTokens.some((t) => String(a.normalizado || '').includes(t)))
      .sort((a, b) => (a.normalizado < b.normalizado ? -1 : a.normalizado > b.normalizado ? 1 : 0))
      .slice(0, 5);
    if (matchedAuthors.length === 0) return [];

    const p = r.pipeline();
    for (const a of matchedAuthors) p.srandmember(`author:${a.id}:books`, 25);
    const lists = await p.exec();
    const mids = new Set();
    for (const l of lists || []) {
      const arr = Array.isArray(l) ? l : l !== null && l !== undefined ? [l] : [];
      for (const m of arr) mids.add(String(m));
    }
    return fetchBooksByMessageIds([...mids]);
  })();

  const [titleBooks, authorBooks] = await Promise.all([titlePart, authorPart]);
  const map = new Map();

  for (const b of titleBooks) {
    map.set(b.messageId, { ...b, score: b.exactPhrase ? 4 : 3 });
  }
  for (const b of authorBooks) {
    const titleHit = tokens.length > 0 && tokens.every((t) => b.tituloNorm.includes(t));
    const score = 2 + (titleHit ? 2 : 0);
    const prev = map.get(b.messageId);
    if (prev) {
      prev.score = Math.max(prev.score, score + 1);
      if (titleHit) prev.exactPhrase = prev.exactPhrase || normQ.length > 0 && b.tituloNorm.includes(normQ);
    } else {
      map.set(b.messageId, { ...b, score, exactPhrase: false });
    }
  }

  return [...map.values()]
    .sort((a, b) => (b.score - a.score) || sortByTitleThenAuthor(a, b))
    .slice(0, limit);
}

export function formatBookResults(header, books) {
  let text = header;
  for (let i = 0; i < books.length; i += 1) {
    const b = books[i];
    const autorTxt = b.autor ? ` - ${b.autor}` : '';
    const candidate = `\n[${i + 1}] 📚 ${b.titulo}${autorTxt} /bm${b.messageId}`;
    if (text.length + candidate.length > MAX_REPLY_CHARS) {
      text += '\n... (escribe más palabras para afinar la búsqueda)';
      break;
    }
    text += candidate;
  }
  return text;
}

// ---------------------------------------------------------------------------
// Formato de respuestas
// ---------------------------------------------------------------------------

export function formatAuthorList(header, authors) {
  let text = header;
  for (let i = 0; i < authors.length; i += 1) {
    const author = authors[i];
    const candidate = `\n[${i + 1}] 📚 ${author.nombre} (${author.total}) /ax${author.id}`;
    if (text.length + candidate.length > MAX_REPLY_CHARS) {
      text += '\n... (recortado)';
      break;
    }
    text += candidate;
  }
  return text;
}

export function formatAuthorBooks(authorId, name, books) {
  let text = `📚 ${name}\nDescargar en tandas: /tdax${authorId}\n`;
  for (let i = 0; i < books.length; i += 1) {
    const book = books[i];
    const titulo = book.titulo || '(sin título)';
    const candidate = `\n[${i + 1}] 📚 ${titulo} - ${name} /bm${book.messageId}`;
    if (text.length + candidate.length > MAX_REPLY_CHARS) {
      text += '\n... (recortado)';
      break;
    }
    text += candidate;
  }
  return text;
}

// ---------------------------------------------------------------------------
// Helpers de traza, respuesta con aviso de respaldo al ADMIN y llamadas a Telegram
// ---------------------------------------------------------------------------

function describeStep(command, step) {
  const map = {
    inicio: `Comando /${command} recibido: empieza el comando`,
    parseado: `Texto reconocido como comando /${command}`,
    redis_SCARD_inicio: `Consultando en Upstash SCARD books:ids para /count`,
    redis_SCARD_ok: `Upstash respondió el contador de libros para /count`,
    redis_SCARD_error: `FALLÓ SCARD books:ids en Upstash para /count`,
    telegram_sendMessage_inicio: `Enviando mensaje de respuesta a Telegram (sendMessage)`,
    telegram_sendMessage_ok: `Telegram aceptó el mensaje enviado (sendMessage OK)`,
    telegram_sendMessage_error: `FALLÓ sendMessage en Telegram (no pudo escribir en ese chat)`,
    fin: `Comando /${command} terminado correctamente`,
    fin_ok: `Comando /${command} terminado correctamente`,
    check_allowed_groups_inicio: `Comprobando en Upstash si el chat está en allowed_groups`,
    check_allowed_groups_ok: `Resultado de comprobación de grupo autorizado`,
    check_allowed_groups_redis_error: `FALLÓ consulta SISMEMBER allowed_groups en Upstash`,
    auth_denied: `Permiso DENEGADO para ejecutar /${command}`,
    redis_SADD_allowed_groups_inicio: `Guardando el grupo en Upstash con SADD allowed_groups`,
    redis_SADD_allowed_groups_ok: `SADD en allowed_groups ejecutado en Upstash`,
    redis_SADD_allowed_groups_error: `FALLÓ SADD allowed_groups en Upstash`,
    redis_SISMEMBER_verificacion: `Verificando con SISMEMBER que el grupo quedó guardado`,
    redis_SISMEMBER_verificacion_error: `FALLÓ verificación SISMEMBER tras SADD`,
    rechazado_no_es_grupo: `/addgroup rechazado: este chat no es un grupo`,
    telegram_getChatMember_bot_inicio: `Consultando a Telegram si el bot es miembro de este grupo`,
    telegram_getChatMember_bot_ok: `Telegram informó de la membresía y permisos del bot en el grupo`,
    telegram_getChatMember_bot_error: `FALLÓ getChatMember del bot en este grupo (¿bot no está en el grupo?)`,
    redis_SREM_allowed_groups_inicio: `Quitando el grupo de allowed_groups con SREM en Upstash`,
    redis_SREM_ok: `SREM en allowed_groups ejecutado en Upstash`,
    redis_SREM_error: `FALLÓ SREM allowed_groups en Upstash`,
    redis_authorBooks_ok: `Libros del autor leídos desde Upstash`,
    redis_authorBooks_error: `FALLÓ lectura de libros del autor en Upstash`,
    datos_libro_ok: `Datos del libro localizados para copiar desde el grupo de origen`,
    copy_cover_inicio: `Copiando portada del libro a Telegram (copyMessage)`,
    copy_cover_ok: `Portada copiada correctamente`,
    copy_cover_error_sigo_con_epub: `No se pudo copiar la portada; se continúa con el EPUB`,
    copy_epub_inicio: `Copiando EPUB del libro a Telegram (copyMessage)`,
    libro_sin_origen: `El libro no tiene origen de Telegram registrado; se omite`,
    copy_error_sigo: `Error al copiar un libro; se continúa con los demás`,
    redis_title_index_inicio: `Buscando en el índice de títulos de Upstash (title:w:*)`,
    redis_title_search_ok: `Búsqueda por título en Upstash completada`,
    redis_all_search_inicio: `Buscando en Upstash por título y por autor (/all)`,
    redis_all_search_ok: `Búsqueda combinada /all en Upstash completada`,
    telegram_rate_limit_wait: `Telegram aplicó límite de ritmo (429); esperando el retry_after indicado para reintentar solo`,
    tdax_tanda_pausa_tiempo: `Tanda de /tdax pausada para no superar el tiempo máximo de Vercel`,
  };
  return map[step] || `/${command}: paso ${step}`;
}

function stepLog(command, step, fields = {}, err = null) {
  const clean = { ...fields };
  const customMsg = clean.msg;
  delete clean.msg;
  delete clean.step_detalle;
  const msg = customMsg || describeStep(command, step);
  const f = { command, step, msg, ...clean };
  if (err) logError('command_step_error', f, err);
  else logInfo('command_step', f);
}

function getBotInfo() {
  if (!botInfoPromise) {
    botInfoPromise = callTelegram('getMe', {}).catch((err) => {
      botInfoPromise = null;
      throw err;
    });
  }
  return botInfoPromise;
}

async function notifyAdminSafe(text, context = {}) {
  try {
    const adminId = getAdminId();
    await sendMessage(adminId, text);
    return true;
  } catch (err) {
    logError('admin_notify_failed', { ...context }, err);
    return false;
  }
}

/**
 * Calcula los permisos reales del bot en un chat.
 * Ojo: cuando el bot tiene status="member", getChatMember NO trae can_send_*;
 * los permisos de un miembro normal son los de chat.permissions (getChat).
 */
async function checkBotPermissions(chatId) {
  const botInfo = await getBotInfo();
  const member = await callTelegram('getChatMember', { chat_id: chatId, user_id: botInfo.id });
  const fullChat = await callTelegram('getChat', { chat_id: chatId });
  const status = member?.status || 'unknown';
  const isGroupAdmin = status === 'administrator' || status === 'creator';
  const gp = fullChat?.permissions || {};

  let canSendText = false;
  let canSendDocs = false;
  let canSendPhotos = false;

  if (isGroupAdmin) {
    canSendText = member.can_post_messages !== false;
    canSendDocs = true;
    canSendPhotos = true;
  } else if (status === 'restricted') {
    canSendText = member.can_send_messages === true;
    canSendDocs = member.can_send_documents === true;
    canSendPhotos = member.can_send_photos === true;
  } else if (status === 'member') {
    canSendText = gp.can_send_messages !== false;
    canSendDocs = gp.can_send_documents !== false;
    canSendPhotos = gp.can_send_photos !== false;
  }

  return {
    status,
    isGroupAdmin,
    canSendText,
    canSendDocs,
    canSendPhotos,
    botUsername: botInfo.username,
    chatTitle: fullChat?.title || '',
  };
}

function permissionAdvice(p) {
  if (p.isGroupAdmin) return '';
  if (!p.canSendText && !p.canSendDocs) {
    return (
      `\n👉 Cómo arreglarlo: en "${p.chatTitle}" el bot tiene status="${p.status}" (no es admin) y los permisos generales del grupo tienen desactivado enviar mensajes y archivos.\n` +
      `Opción A (recomendada): haz administrador a @${p.botUsername} en ese grupo (permiso de publicar mensajes).\n` +
      `Opción B: en Permisos del grupo, dale a @${p.botUsername} permiso individual de «Enviar mensajes» y «Enviar archivos/media».`
    );
  }
  if (!p.canSendText) {
    return `\n👉 Falta permiso de enviar mensajes de texto a @${p.botUsername} en este grupo.`;
  }
  return '';
}

/**
 * Envía un mensaje al chat de origen registrando los pasos en los logs.
 * Si no puede escribir en ese chat, avisa por privado al ADMIN con el motivo exacto
 * y el diagnóstico de permisos del bot en ese grupo.
 */
async function replyTracked(command, chatId, text, extra = {}, replyToMessageId = null) {
  const adminId = getAdminId();
  stepLog(command, 'telegram_sendMessage_inicio', { chat_id: chatId, chars: text.length, ...extra });
  try {
    const sent = await sendMessage(chatId, text, {
      command,
      maxRetries: 2,
      deadlineMs: Date.now() + 45_000,
      reply_to_message_id: replyToMessageId,
    });
    stepLog(command, 'telegram_sendMessage_ok', {
      chat_id: chatId,
      sent_message_id: sent?.message_id,
      ...extra,
    });
    return true;
  } catch (err) {
    stepLog(command, 'telegram_sendMessage_error', { chat_id: chatId, ...extra }, err);
    if (Number(chatId) !== Number(adminId)) {
      let permInfo = '';
      try {
        const p = await checkBotPermissions(chatId);
        permInfo = `\nEstado del bot ahí: status=${p.status} (admin_grupo=${p.isGroupAdmin}), puede_texto=${p.canSendText}, puede_docs=${p.canSendDocs}, puede_fotos=${p.canSendPhotos}` + permissionAdvice(p);
      } catch {
        permInfo = '';
      }
      await notifyAdminSafe(
        `⚠️ El bot NO pudo escribir en el chat ${chatId} al responder a /${command}.\n` +
          `Motivo de Telegram: ${err.message}${permInfo}\n\n` +
          `Lo que intentaba enviar:\n${text.slice(0, 2500)}`,
        { command, original_chat_id: chatId }
      );
    }
    return false;
  }
}

// ---------------------------------------------------------------------------
// Comandos
// ---------------------------------------------------------------------------

async function startCommand(chatId, userId) {
  stepLog('start', 'inicio', { chat_id: chatId, user_id: userId });
  await replyTracked('start', chatId, WELCOME_MESSAGE);
}

async function idCommand(chatId, userId, message) {
  const senderChat = message?.sender_chat?.id;
  const text = `Chat ID: ${chatId}\nUser ID: ${userId}${senderChat ? `\nSender chat ID: ${senderChat}` : ''}`;
  stepLog('id', 'inicio', { chat_id: chatId, user_id: userId });
  await replyTracked('id', chatId, text);
}

async function versionCommand(chatId, userId) {
  stepLog('version', 'inicio', { chat_id: chatId, user_id: userId });
  await replyTracked('version', chatId, `Versión: ${BOT_VERSION}`);
}

async function countCommand(chatId, userId) {
  const t0 = Date.now();
  stepLog('count', 'inicio', { chat_id: chatId, user_id: userId, msg: 'Comando /count recibido: iniciando consulta de contador' });

  let total;
  try {
    stepLog('count', 'redis_SCARD_inicio', { chat_id: chatId, key: 'books:ids' });
    total = await countEpubs();
    stepLog('count', 'redis_SCARD_ok', { chat_id: chatId, total, ms: Date.now() - t0 });
  } catch (err) {
    stepLog('count', 'redis_SCARD_error', { chat_id: chatId, ms: Date.now() - t0 }, err);
    await replyTracked('count', chatId, `No pude leer el contador en Upstash: ${err.message}`);
    return;
  }

  await replyTracked('count', chatId, `EPUBs subidos a Telegram: ${total}`, { total });
  stepLog('count', 'fin', { chat_id: chatId, total, ms_total: Date.now() - t0 });
}


async function lastCommand(chatId, userId, argText, messageId = null) {
  const t0 = Date.now();
  stepLog('last', 'inicio', { chat_id: chatId, user_id: userId, arg: argText || null });
  try {
    stepLog('last', 'redis_books_ids_inicio', { chat_id: chatId });
    const r = getRedis();
    const allMidsStr = await r.smembers('books:ids');
    let allMids = [];
    if (allMidsStr && typeof allMidsStr === 'object') {
      allMids = allMidsStr.filter((m) => m !== null && m !== undefined).map((m) => Number(m));
    }
    // Ordenar de mayor a menor (msj ID más alto = más reciente)
    allMids.sort((a, b) => b - a);
    const last30 = allMids.slice(0, 30);
    stepLog('last', 'last30_selected', { chat_id: chatId, count: last30.length });

    // Obtener detalles de cada libro
    const rawBooks = await r.mget(...last30.map((m) => `book:${m}`));
    const books = rawBooks
      .filter((b) => b && typeof b === 'object' && b.message_id !== null && b.message_id !== undefined)
      .map((b) => ({
        messageId: b.message_id,
        titulo: b.titulo || '(sin título)',
        autor: b.autor || '(sin autor)',
        calibreId: b.calibre_id !== null && b.calibre_id !== undefined ? Number(b.calibre_id) : 0,
      }));
    stepLog('last', 'last_books_fetched', { chat_id: chatId, found: books.length });

    // Formatear respuesta
    let text = `📚 Últimos ${books.length} libro(s) subido(s):\n`;
    const MAX = 30;
    for (let i = 0; i < books.length; i += 1) {
      const b = books[i];
      const candidate = `\n[${i + 1}] 📚 ${b.autor} - ${b.titulo} /bm${b.messageId}`;
      if (text.length + candidate.length > 3800) {
        text += '\n... (demás libros cortados)';
        break;
      }
      text += candidate;
    }
    await replyTracked('last', chatId, text, {}, messageId);
    stepLog('last', 'fin_ok', { chat_id: chatId, found: books.length, ms_total: Date.now() - t0 });
  } catch (err) {
    stepLog('last', 'error', { chat_id: chatId, arg: argText }, err);
    await replyTracked('last', chatId, 'No pude obtener la lista de libros recientes.');
  }
}
async function autorCommand(chatId, userId, query) {
  const t0 = Date.now();
  stepLog('autor', 'inicio', { chat_id: chatId, user_id: userId, query: query || null });
  try {
    stepLog('autor', 'redis_listAuthors_inicio', { chat_id: chatId });
    const authors = await listAuthors(query || null);
    stepLog('autor', 'redis_listAuthors_ok', { chat_id: chatId, shown: authors.length, ms: Date.now() - t0 });
    if (authors.length === 0) {
      await replyTracked('autor', chatId, query ? `No encontré autores para '${query}'.` : 'No hay autores registrados todavía.');
      return;
    }
    const header = query ? `Seleccione un Autor (${query}):` : 'Seleccione un Autor:';
    await replyTracked('autor', chatId, formatAuthorList(header, authors));
  } catch (err) {
    stepLog('autor', 'error', { chat_id: chatId, query }, err);
    await replyTracked('autor', chatId, 'No pude leer los autores.');
  }
}

async function titleCommand(chatId, userId, query, messageId = null) {
  const t0 = Date.now();
  const q = (query || '').trim();
  stepLog('title', 'inicio', { chat_id: chatId, user_id: userId, query: q || null });
  try {
    stepLog('title', 'redis_title_index_inicio', { chat_id: chatId, tokens: titleTokens(q) });
    const books = await searchBooksByTitle(q, SEARCH_BOOKS_LIMIT);
    stepLog('title', 'redis_title_search_ok', {
      chat_id: chatId,
      found: books.length,
      random: !q,
      ms: Date.now() - t0,
    });
    if (books.length === 0) {
      await replyTracked('title', chatId, q ? `No se encontraron resultados para '${q}'.` : 'No se encontraron resultados.', {}, messageId);
      return;
    }
    const header = q
      ? `Seleccione un libro para descargar (${q}):\n`
      : 'Seleccione un libro aleatorio para descargar:\n';
    await replyTracked('title', chatId, formatBookResults(header, books), {}, messageId);
  } catch (err) {
    stepLog('title', 'error', { chat_id: chatId, query: q }, err);
    await replyTracked('title', chatId, 'No pude buscar libros por título.', {}, messageId);
  }
}

async function allCommand(chatId, userId, query, messageId = null) {
  const t0 = Date.now();
  const q = (query || '').trim();
  stepLog('all', 'inicio', { chat_id: chatId, user_id: userId, query: q || null });
  try {
    stepLog('all', 'redis_all_search_inicio', { chat_id: chatId, tokens: titleTokens(q) });
    const books = await searchBooksAll(q, SEARCH_BOOKS_LIMIT);
    stepLog('all', 'redis_all_search_ok', {
      chat_id: chatId,
      found: books.length,
      random: !q,
      ms: Date.now() - t0,
    });
    if (books.length === 0) {
      await replyTracked('all', chatId, q ? `No se encontraron resultados para '${q}'.` : 'No se encontraron resultados.', {}, messageId);
      return;
    }
    const header = q
      ? `Seleccione un libro para descargar (${q}):\n`
      : 'Seleccione un libro aleatorio para descargar:\n';
    await replyTracked('all', chatId, formatBookResults(header, books), {}, messageId);
  } catch (err) {
    stepLog('all', 'error', { chat_id: chatId, query: q }, err);
    await replyTracked('all', chatId, 'No pude hacer la búsqueda.', {}, messageId);
  }
}

async function axCommand(chatId, userId, authorId) {
  const t0 = Date.now();
  stepLog('ax', 'inicio', { chat_id: chatId, user_id: userId, author_id: authorId });
  try {
    const { name, books } = await authorBooks(authorId);
    stepLog('ax', 'redis_authorBooks_ok', { chat_id: chatId, books: books.length, ms: Date.now() - t0 });
    if (name === null) {
      await replyTracked('ax', chatId, 'No encontré ese autor.');
    } else if (books.length === 0) {
      await replyTracked('ax', chatId, `${name} no tiene libros subidos.`);
    } else {
      await replyTracked('ax', chatId, formatAuthorBooks(authorId, name, books));
    }
  } catch (err) {
    stepLog('ax', 'error', { chat_id: chatId, author_id: authorId }, err);
    await replyTracked('ax', chatId, 'No pude leer los libros del autor.');
  }
}

async function serieCommand(chatId, userId, query) {
  const t0 = Date.now();
  stepLog('serie', 'inicio', { chat_id: chatId, user_id: userId, query: query || null });
  try {
    const series = await listSeries(query || null);
    stepLog('serie', 'redis_listSeries_ok', { chat_id: chatId, shown: series.length, ms: Date.now() - t0 });
    if (series.length === 0) {
      await replyTracked('serie', chatId, query ? `No encontré series para '${query}'.` : 'No hay series registradas todavía. Ejecuta la indexación de series en Upstash.');
      return;
    }
    const header = query ? `Seleccione una Serie (${query}):` : 'Seleccione una Serie:';
    await replyTracked('serie', chatId, formatSeriesList(header, series));
  } catch (err) {
    stepLog('serie', 'error', { chat_id: chatId, query }, err);
    await replyTracked('serie', chatId, 'No pude leer las series.');
  }
}

async function seCommand(chatId, userId, seriesId) {
  const t0 = Date.now();
  stepLog('se', 'inicio', { chat_id: chatId, user_id: userId, series_id: seriesId });
  try {
    const { name, books } = await seriesBooks(seriesId);
    stepLog('se', 'redis_seriesBooks_ok', { chat_id: chatId, books: books.length, ms: Date.now() - t0 });
    if (name === null) {
      await replyTracked('se', chatId, 'No encontré esa serie. Asegúrate de haber indexado series en Upstash.');
    } else if (books.length === 0) {
      await replyTracked('se', chatId, `${name} no tiene libros subidos.`);
    } else {
      await replyTracked('se', chatId, formatSeriesBooks(seriesId, name, books));
    }
  } catch (err) {
    stepLog('se', 'error', { chat_id: chatId, series_id: seriesId }, err);
    await replyTracked('se', chatId, 'No pude leer los libros de la serie.');
  }
}

async function sendBookCopy(chatId, userId, book, command, pacer = null, deadlineMs = null) {
  const { chatId: groupChatId, messageId: storedId, titulo } = book;
  const coverId = book.coverMessageId || (storedId > 1 ? storedId - 1 : null);
  let coverOk = false;
  const tgOpts = { command, maxRetries: 3, deadlineMs };

  stepLog(command, 'datos_libro_ok', {
    chat_id: chatId,
    source_chat_id: groupChatId,
    message_id: storedId,
    cover_id: coverId,
    title: titulo,
  });

  if (coverId) {
    try {
      if (pacer) await pacer.waitTurn();
      stepLog(command, 'copy_cover_inicio', { chat_id: chatId, cover_id: coverId });
      await copyMessage(chatId, groupChatId, coverId, tgOpts);
      coverOk = true;
      stepLog(command, 'copy_cover_ok', { chat_id: chatId, cover_id: coverId });
    } catch (err) {
      if (err?.deadlineExceeded) throw err;
      stepLog(command, 'copy_cover_error_sigo_con_epub', { chat_id: chatId, cover_id: coverId }, err);
    }
  }

  if (pacer) await pacer.waitTurn();
  stepLog(command, 'copy_epub_inicio', { chat_id: chatId, message_id: storedId });
  await copyMessage(chatId, groupChatId, storedId, tgOpts);
  return { coverOk };
}

async function tdaxCommand(chatId, userId, authorId, desdeArg = 1) {
  const t0 = Date.now();
  const desde = Number.isInteger(desdeArg) && desdeArg > 0 ? desdeArg : 1;
  const isGroup = Number(chatId) < 0;
  // Telegram limita a ~20 mensajes/minuto por grupo (portada+EPUB = 2 mensajes por libro).
  // Con maxDuration=60s en Vercel enviamos tandas de 5 en grupos (~32 s) y 20 en privado (~22 s),
  // y además cortamos limpio si el tiempo total supera el presupuesto de seguridad.
  const maxBatch = isGroup ? 5 : 20;
  const timeBudgetMs = 44_000;
  const deadlineMs = t0 + timeBudgetMs;
  stepLog('tdax', 'inicio', { chat_id: chatId, user_id: userId, author_id: authorId, desde, max_batch: maxBatch });

  let name;
  let books;
  try {
    ({ name, books } = await authorBooks(authorId));
    stepLog('tdax', 'redis_authorBooks_ok', { chat_id: chatId, books: books.length, ms: Date.now() - t0 });
  } catch (err) {
    stepLog('tdax', 'redis_authorBooks_error', { chat_id: chatId, author_id: authorId }, err);
    await replyTracked('tdax', chatId, 'No pude leer los libros del autor.');
    return;
  }

  if (name === null) {
    await replyTracked('tdax', chatId, 'No encontré ese autor.');
    return;
  }
  if (books.length === 0) {
    await replyTracked('tdax', chatId, `${name} no tiene libros subidos.`);
    return;
  }

  const total = books.length;
  const startIdx = desde - 1;
  if (startIdx >= total) {
    await replyTracked(
      'tdax',
      chatId,
      `${name} tiene ${total} libro(s) en total y ya no quedan más a partir del nº ${desde}.\nPara empezar de nuevo: /tdax${authorId}`
    );
    return;
  }

  const toSend = books.slice(startIdx, startIdx + maxBatch);
  await replyTracked(
    'tdax',
    chatId,
    `Enviando ${toSend.length} libro(s) de ${name} (${startIdx + 1} al ${startIdx + toSend.length} de ${total}).` +
      (isGroup ? '\nEn grupos envío con pausa entre mensajes para respetar el límite de Telegram; tardo ~30 segundos.' : '')
  );

  const pacer = createChatPacer(chatId);
  let sent = 0;
  let failed = 0;
  let processed = 0;
  let stoppedEarly = false;

  for (const b of toSend) {
    if (Date.now() > deadlineMs - 7_000) {
      stoppedEarly = true;
      break;
    }
    try {
      const book = await findBookByMessageId(b.messageId);
      if (!book || book.messageId === null || book.chatId === null) {
        stepLog('tdax', 'libro_sin_origen', { chat_id: chatId, message_id: b.messageId, title: b.titulo });
        failed += 1;
        processed += 1;
        continue;
      }
      await sendBookCopy(chatId, userId, book, 'tdax', pacer, deadlineMs);
      sent += 1;
      processed += 1;
    } catch (err) {
      if (err?.deadlineExceeded) {
        stoppedEarly = true;
        stepLog('tdax', 'tdax_tanda_pausa_tiempo', {
          chat_id: chatId,
          message_id: b.messageId,
          title: b.titulo,
          msg: 'Tanda pausada para no agotar el tiempo máximo de Vercel; se indica enlace para continuar',
        });
        break;
      }
      failed += 1;
      processed += 1;
      stepLog('tdax', 'copy_error_sigo', { chat_id: chatId, message_id: b.messageId, title: b.titulo }, err);
    }
  }

  const nextDesde = startIdx + processed + 1;
  const remaining = nextDesde <= total ? total - nextDesde + 1 : 0;
  let resumen = `Listo: ${sent} libro(s) enviado(s) de ${name}${failed ? `, ${failed} con error` : ''}.`;
  if (remaining > 0) {
    if (stoppedEarly) resumen += '\n⏱️ Tanda pausada a tiempo para respetar los límites de Telegram.';
    resumen += `\nQuedan ${remaining} libro(s). Para continuar: /tdax${authorId} ${nextDesde}`;
  }

  stepLog('tdax', 'fin_ok', {
    chat_id: chatId,
    author_id: authorId,
    desde,
    sent,
    failed,
    restantes: remaining,
    ms_total: Date.now() - t0,
  });
  await replyTracked('tdax', chatId, resumen);
}

async function bmCommand(chatId, userId, messageId) {
  const t0 = Date.now();
  stepLog('bm', 'inicio', { chat_id: chatId, user_id: userId, message_id: messageId });
  let book;
  try {
    book = await findBookByMessageId(messageId);
  } catch (err) {
    stepLog('bm', 'redis_get_book_error', { chat_id: chatId, message_id: messageId }, err);
    await replyTracked('bm', chatId, 'No pude leer el libro.');
    return;
  }
  if (!book || book.messageId === null || book.chatId === null) {
    stepLog('bm', 'libro_no_encontrado', { chat_id: chatId, message_id: messageId });
    await replyTracked('bm', chatId, 'No encontré ese libro.');
    return;
  }

  const { chatId: groupChatId, messageId: storedId, titulo } = book;
  const coverId = book.coverMessageId || (storedId > 1 ? storedId - 1 : null);
  let coverOk = false;

  stepLog('bm', 'datos_libro_ok', {
    chat_id: chatId,
    source_chat_id: groupChatId,
    message_id: storedId,
    cover_id: coverId,
  });

  if (coverId) {
    try {
      stepLog('bm', 'copy_cover_inicio', { chat_id: chatId, cover_id: coverId });
      await copyMessage(chatId, groupChatId, coverId, { command: 'bm', maxRetries: 2, deadlineMs: Date.now() + 40_000 });
      coverOk = true;
      stepLog('bm', 'copy_cover_ok', { chat_id: chatId, cover_id: coverId });
    } catch (err) {
      stepLog('bm', 'copy_cover_error_sigo_con_epub', { chat_id: chatId, cover_id: coverId }, err);
    }
  }

  try {
    stepLog('bm', 'copy_epub_inicio', { chat_id: chatId, message_id: storedId });
    await copyMessage(chatId, groupChatId, storedId, { command: 'bm', maxRetries: 3, deadlineMs: Date.now() + 40_000 });
  } catch (err) {
    stepLog('bm', 'copy_epub_error', { chat_id: chatId, source_chat_id: groupChatId, message_id: storedId }, err);
    await replyTracked('bm', chatId, `No pude recuperar el libro de Telegram: ${err.message}`);
    return;
  }

  stepLog('bm', 'fin_ok', { chat_id: chatId, message_id: storedId, cover_ok: coverOk, ms_total: Date.now() - t0 });
}

async function addGroupCommand(chat, userId) {
  const t0 = Date.now();
  const type = chat.type || '';
  stepLog('addgroup', 'inicio', { chat_id: chat.id, chat_type: type, chat_title: chat.title, user_id: userId });

  if (type !== 'group' && type !== 'supergroup') {
    stepLog('addgroup', 'rechazado_no_es_grupo', { chat_id: chat.id, chat_type: type });
    await replyTracked(
      'addgroup',
      chat.id,
      `Este comando solo funciona dentro de un grupo (este chat es de tipo "${type}"). Escribe /addgroup en el grupo que quieras autorizar.`
    );
    return;
  }

  // 1) Comprobar en Telegram cómo ve el bot este grupo (miembro, permisos reales de grupo, etc.)
  let perms = null;
  try {
    stepLog('addgroup', 'telegram_getChatMember_bot_inicio', { chat_id: chat.id });
    perms = await checkBotPermissions(chat.id);
    stepLog('addgroup', 'telegram_getChatMember_bot_ok', {
      chat_id: chat.id,
      status: perms.status,
      can_send: perms.canSendText,
      can_docs: perms.canSendDocs,
    });
  } catch (err) {
    stepLog('addgroup', 'telegram_getChatMember_bot_error', { chat_id: chat.id }, err);
  }

  // 2) Guardar en Upstash
  let added;
  try {
    stepLog('addgroup', 'redis_SADD_allowed_groups_inicio', { chat_id: chat.id, redis_key: ALLOWED_GROUPS_KEY });
    added = await getRedis().sadd(ALLOWED_GROUPS_KEY, String(chat.id));
    stepLog('addgroup', 'redis_SADD_allowed_groups_ok', {
      chat_id: chat.id,
      added: Number(added),
      ms: Date.now() - t0,
    });
  } catch (err) {
    stepLog('addgroup', 'redis_SADD_allowed_groups_error', { chat_id: chat.id }, err);
    await replyTracked(
      'addgroup',
      chat.id,
      `❌ Falló SADD en Upstash al guardar el grupo ${chat.id}.\nError: ${err.message}`
    );
    return;
  }

  // 3) Verificar que realmente está guardado en Redis (SISMEMBER)
  try {
    const check = await isAllowedGroup(chat.id);
    stepLog('addgroup', 'redis_SISMEMBER_verificacion', { chat_id: chat.id, allowed: check });
    if (!check) {
      await replyTracked(
        'addgroup',
        chat.id,
        `⚠️ Hice SADD en allowed_groups pero al comprobar con SISMEMBER devuelve false para ${chat.id}. Revisa qué base de datos de Upstash usa Vercel.`
      );
      return;
    }
  } catch (err) {
    stepLog('addgroup', 'redis_SISMEMBER_verificacion_error', { chat_id: chat.id }, err);
  }

  const title = chat.title ? ` (${chat.title})` : '';
  logInfo('addgroup_ok', { chat_id: chat.id, chat_type: type, chat_title: chat.title, user_id: userId, was_new: Number(added) === 1 });
  const warnPerms =
    perms && !perms.canSendText
      ? `\n\n⚠️ Ojo: ahora mismo el bot NO tiene permiso para escribir en este grupo (status=${perms.status}, permisos de texto=${perms.canSendText}, docs=${perms.canSendDocs}).`
      : '';
  await replyTracked(
    'addgroup',
    chat.id,
    `✅ Grupo autorizado${title} (ID: ${chat.id}).\n` +
      'Los miembros de este grupo ya pueden consultar libros (/count, /autor, /ax<id>) y descargarlos (/bm<id>).'
      + warnPerms
  );

  // Aviso privado garantizado al ADMIN si el grupo se guardó pero el bot no puede hablar ahí
  if (perms && (!perms.canSendText || !perms.canSendDocs)) {
    await notifyAdminSafe(
      `✅ /addgroup SÍ guardó en Upstash el grupo "${chat.title || ''}" (${chat.id}) en allowed_groups.\n` +
        `⚠️ PERO el bot no puede responder ahí todavía:\n` +
        `• status=${perms.status} (es admin del grupo: ${perms.isGroupAdmin})\n` +
        `• puede enviar texto: ${perms.canSendText}\n` +
        `• puede enviar EPUBs (documentos): ${perms.canSendDocs}\n` +
        `• puede enviar portadas (fotos): ${perms.canSendPhotos}` +
        permissionAdvice(perms) +
        `\n\nMientras no le des permiso, nadie recibirá respuestas dentro de ese grupo. Tú puedes probarle desde tu privado con /diag o revisar allowed_groups.`,
      { command: 'addgroup', original_chat_id: chat.id }
    );
  }
  stepLog('addgroup', 'fin_ok', { chat_id: chat.id, ms_total: Date.now() - t0 });
}

async function delGroupCommand(chat, userId) {
  const t0 = Date.now();
  stepLog('delgroup', 'inicio', { chat_id: chat.id, chat_type: chat.type, chat_title: chat.title, user_id: userId });
  let removed;
  try {
    stepLog('delgroup', 'redis_SREM_allowed_groups_inicio', { chat_id: chat.id });
    removed = await getRedis().srem(ALLOWED_GROUPS_KEY, String(chat.id));
    stepLog('delgroup', 'redis_SREM_ok', { chat_id: chat.id, removed: Number(removed), ms: Date.now() - t0 });
  } catch (err) {
    stepLog('delgroup', 'redis_SREM_error', { chat_id: chat.id }, err);
    await replyTracked('delgroup', chat.id, `❌ Falló SREM en Upstash: ${err.message}`);
    return;
  }
  logInfo('delgroup_ok', { chat_id: chat.id, user_id: userId, was_present: Number(removed) === 1 });
  const title = chat.title ? ` (${chat.title})` : '';
  await replyTracked(
    'delgroup',
    chat.id,
    `Grupo eliminado de la lista de autorizados${title} (ID: ${chat.id}).\nSolo el ADMIN podrá seguir usando los comandos aquí.`
  );
}

async function eventsCommand(chatId, userId) {
  stepLog('events', 'inicio', { chat_id: chatId, user_id: userId });
  const events = await getRecentEvents(45);
  if (events.length === 0) {
    await replyTracked(
      'events',
      chatId,
      'El historial de eventos (bot:events) está vacío. Si acabas de enviar /addgroup en un grupo y no aparece nada aquí, ese mensaje NO llegó al bot (el bot no está en ese grupo, es un canal, o Vercel devolvió error antes de procesarlo).'
    );
    return;
  }
  const header =
    `Últimos ${events.length} pasos/eventos (hora UTC). Si tu /addgroup del grupo no aparece aquí, Telegram nunca lo entregó al bot:\n\n`;
  let chunk = header;
  for (const e of events) {
    const line = `${formatEventLine(e)}\n`;
    if (chunk.length + line.length > MAX_REPLY_CHARS) {
      await replyTracked('events', chatId, chunk);
      chunk = '';
    }
    chunk += line;
  }
  if (chunk.trim()) await replyTracked('events', chatId, chunk);
}

async function diagCommand(chat, userId, isAdmin, updateKind, senderChatId) {
  stepLog('diag', 'inicio', { chat_id: chat.id, chat_type: chat.type, user_id: userId, is_admin: isAdmin });
  const lines = [
    `🔍 Diagnóstico calibre-bot ${BOT_VERSION}`,
    `Chat: id=${chat.id} type=${chat.type || '?'} title=${chat.title || '-'}`,
    `Update recibido como: ${updateKind}`,
    `User from.id=${userId} (ADMIN configurado=${getAdminId()}) → esAdmin=${isAdmin}`,
  ];
  if (senderChatId !== null && senderChatId !== undefined) {
    lines.push(`⚠️ sender_chat.id=${senderChatId}: este mensaje se envió "como grupo/canal" (anónimo), no como tu usuario personal.`);
  }

  // ¿Bot existe / miembro de este chat y con qué permisos reales?
  try {
    const p = await checkBotPermissions(chat.id);
    lines.push(`Bot en Telegram: @${p.botUsername}`);
    lines.push(`Membresía en este chat: status=${p.status} (admin del grupo=${p.isGroupAdmin})`);
    lines.push(`Puede enviar → texto: ${p.canSendText} | EPUBs (docs): ${p.canSendDocs} | portadas (fotos): ${p.canSendPhotos}`);
    if (!p.canSendText || !p.canSendDocs) {
      lines.push(permissionAdvice(p).trim());
    }
  } catch (err) {
    lines.push(`❌ Comprobación de permisos del bot FALLÓ: ${err.message}`);
  }

  // ¿Grupo en allowed_groups?
  try {
    const allowed = await isAllowedGroup(chat.id);
    lines.push(`¿Este chat está en allowed_groups? ${allowed ? 'SÍ ✅' : 'NO ❌'}`);
    const all = await getRedis().smembers(ALLOWED_GROUPS_KEY);
    lines.push(`Grupos en allowed_groups ahora: ${all && all.length ? all.join(', ') : '(ninguno)'}`);
  } catch (err) {
    lines.push(`❌ Lectura de allowed_groups FALLÓ: ${err.message}`);
  }

  // ¿Upstash deja escribir desde el bot en Vercel?
  try {
    const probeKey = `__diag_probe_${Date.now()}`;
    await getRedis().sadd(probeKey, '1');
    await getRedis().del(probeKey);
    lines.push('Escritura en Upstash (SADD+DEL): OK ✅');
  } catch (err) {
    lines.push(`❌ Escritura en Upstash FALLÓ: ${err.message}`);
  }

  await replyTracked('diag', chat.id, lines.join('\n'));
}

// ---------------------------------------------------------------------------
// Punto de entrada compartido (webhook en Vercel y polling en local)
// ---------------------------------------------------------------------------

async function dispatchUpdate(update) {
  const updateId = update?.update_id;

  // Eventos de "metieron / expulsaron / promovieron al bot" en grupos o canales
  if (update?.my_chat_member) {
    const m = update.my_chat_member;
    logInfo('my_chat_member', {
      update_id: updateId,
      chat_id: m.chat?.id,
      chat_type: m.chat?.type,
      chat_title: m.chat?.title,
      from_status: m.old_chat_member?.status,
      to_status: m.new_chat_member?.status,
    });
    return;
  }

  const isChannelPost = Boolean(update?.channel_post || update?.edited_channel_post);
  const message = update?.message || update?.edited_message || update?.channel_post || update?.edited_channel_post;
  if (!message || !message.chat) {
    logInfo('update_ignored', {
      update_id: updateId,
      reason: 'sin_message_ni_chat',
      detail: `claves del update: ${Object.keys(update || {}).join(',')}`,
    });
    return;
  }

  const updateKind = update?.channel_post
    ? 'channel_post'
    : update?.edited_channel_post
      ? 'edited_channel_post'
      : update?.edited_message
        ? 'edited_message'
        : 'message';

  const chat = message.chat;
  const chatId = chat.id;
  const chatType = chat.type;
  const userId = message.from ? message.from.id : null;
  const senderChatId = message.sender_chat?.id ?? null;
  const text = typeof message.text === 'string' ? message.text : null;
  const messageId = message.message_id;

  logInfo('update_received', {
    update_id: updateId,
    chat_id: chatId,
    chat_type: chatType,
    chat_title: message.chat.title,
    user_id: userId,
    sender_chat_id: senderChatId,
    update_kind: updateKind,
    text: text !== null ? text.slice(0, 120) : null,
  });

  if (text === null) {
    logInfo('update_ignored', { update_id: updateId, chat_id: chatId, reason: 'mensaje_sin_texto' });
    return;
  }

  // Parseo del comando
  let action = null;
  let numArg = 0;
  let argsText = '';

  const axMatch = /^\/ax(\d+)(?:@\w+)?(?:\s|$)/.exec(text);
  const tdaxMatch = /^\/tdax(\d+)(?:@\w+)?(?:\s|$)/.exec(text);
  const seMatch = /^\/se(\d+)(?:@\w+)?(?:\s|$)/.exec(text);
  const bmMatch = /^\/bm(\d+)(?:@\w+)?(?:\s|$)/.exec(text);
  const cmdMatch = /^\/([A-Za-z0-9_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text);

  if (axMatch) {
    action = 'ax';
    numArg = Number(axMatch[1]);
  } else if (tdaxMatch) {
    action = 'tdax';
    numArg = Number(tdaxMatch[1]);
    argsText = text.slice(tdaxMatch[0].length).trim();
  } else if (seMatch) {
    action = 'se';
    numArg = Number(seMatch[1]);
  } else if (bmMatch) {
    action = 'bm';
    numArg = Number(bmMatch[1]);
  } else if (cmdMatch) {
    action = cmdMatch[1].toLowerCase();
    argsText = (cmdMatch[2] || '').trim();
  } else {
    logInfo('update_ignored', { update_id: updateId, chat_id: chatId, reason: 'no_tiene_formato_comando', text: text.slice(0, 80) });
    return;
  }

  stepLog(action, 'parseado', { chat_id: chatId, chat_type: chatType, user_id: userId, update_kind: updateKind });

  getAdminId();
  getToken();
  const adminId = getAdminId();
  const isAdmin = userId !== null && userId === adminId;
  const isAnonymousGroupSender = senderChatId !== null || userId === 1087968824;

  logInfo('perm_check', {
    chat_id: chatId,
    user_id: userId,
    admin_id: adminId,
    is_admin: isAdmin,
    anonymous_sender: isAnonymousGroupSender,
    action,
  });

  // En canales solo respondemos a diagnóstico/gestión, para no hacer ruido en publicaciones.
  if (isChannelPost && !['diag', 'addgroup', 'delgroup'].includes(action)) {
    logInfo('update_ignored', { update_id: updateId, chat_id: chatId, reason: 'channel_post_no_gestion', action });
    return;
  }

  // Comandos exclusivos del ADMIN (gestión y diagnóstico) en cualquier chat
  if (action === 'addgroup' || action === 'delgroup' || action === 'diag' || action === 'events') {
    if (!isAdmin) {
      const motivoLog = isAnonymousGroupSender
        ? `mensaje enviado como administrador anónimo/canal (from.id=${userId}, sender_chat=${senderChatId})`
        : `from.id=${userId} no es ADMIN`;
      const motivoPublico = isAnonymousGroupSender
        ? 'Si estás escribiendo como administrador anónimo, desactiva «Permanecer anónimo» y envíalo como tu usuario personal.'
        : 'Este comando es solo para el administrador del bot.';
      stepLog(action, 'auth_denied', { chat_id: chatId, reason: motivoLog });
      await replyTracked(action, chatId, `No autorizado.\n${motivoPublico}`);
      await notifyAdminSafe(
        `ℹ️ Intento de /${action} NO autorizado en chat ${chatId} (${chat.title || chat.type || ''}):\n` +
          `- from.id=${userId} (ADMIN=${adminId})\n` +
          (senderChatId !== null ? `- sender_chat.id=${senderChatId} (mensaje anónimo/del grupo)\n` : '') +
          `- Texto: ${text.slice(0, 100)}`,
        { command: action, original_chat_id: chatId }
      );
      return;
    }

    if (action === 'addgroup') await addGroupCommand(message.chat, userId);
    else if (action === 'delgroup') await delGroupCommand(message.chat, userId);
    else if (action === 'diag') await diagCommand(message.chat, userId, isAdmin, updateKind, senderChatId);
    else if (action === 'events') await eventsCommand(chatId, userId);
    return;
  }

  // Resto de comandos (consulta/descarga): ADMIN en cualquier chat, o cualquier
  // miembro dentro de un grupo autorizado con /addgroup.
  if (!isAdmin) {
    let groupAllowed = false;
    try {
      stepLog(action, 'check_allowed_groups_inicio', { chat_id: chatId, user_id: userId });
      groupAllowed = await isAllowedGroup(chatId);
      stepLog(action, 'check_allowed_groups_ok', { chat_id: chatId, allowed: groupAllowed });
    } catch (err) {
      stepLog(action, 'check_allowed_groups_redis_error', { chat_id: chatId, user_id: userId }, err);
    }
    if (!groupAllowed) {
      logInfo('auth_denied', {
        chat_id: chatId,
        chat_type: chatType,
        user_id: userId,
        action,
        reason: 'not_admin_and_chat_not_in_allowed_groups',
      });
      await replyTracked(action, chatId, 'No autorizado.');
      return;
    }
  }

  logInfo('auth_ok', { chat_id: chatId, chat_type: chatType, user_id: userId, via: isAdmin ? 'admin' : 'allowed_group', action });

  switch (action) {
    case 'ax':
      await axCommand(chatId, userId, numArg);
      break;
    case 'tdax': {
      const desdeNum = Number.parseInt(String(argsText || '').trim().split(/\s+/)[0], 10);
      const desde = Number.isInteger(desdeNum) && desdeNum > 0 ? desdeNum : 1;
      await tdaxCommand(chatId, userId, numArg, desde);
      break;
    }
    case 'bm':
      await bmCommand(chatId, userId, numArg);
      break;
    case 'start':
    case 'help':
      await replyTracked(action, chatId, WELCOME_MESSAGE);
      break;
    case 'id':
      await idCommand(chatId, userId, message);
      break;
    case 'version':
      await versionCommand(chatId, userId);
      break;
    case 'count':
      await countCommand(chatId, userId);
      break;
    case 'last':
      await lastCommand(chatId, userId, argsText, messageId);
      break;
    case 'autor':
      await autorCommand(chatId, userId, argsText);
      break;
    case 'title':
      await titleCommand(chatId, userId, argsText, messageId);
      break;
    case 'all':
      await allCommand(chatId, userId, argsText, messageId);
      break;
    case 'serie':
    case 'series':
      await serieCommand(chatId, userId, argsText);
      break;
    case 'se':
      await seCommand(chatId, userId, numArg);
      break;
    default:
      logInfo('unknown_command', { chat_id: chatId, user_id: userId, action, text: text.slice(0, 120) });
      break;
  }
}

export async function handleUpdate(update) {
  try {
    await dispatchUpdate(update);
  } catch (err) {
    logError('unhandled_error', { update_id: update?.update_id }, err);
    await notifyAdminSafe(`❌ Error no controlado en el bot (update ${update?.update_id}):\n${err.message}`).catch(() => {});
  } finally {
    // Garantizar que los pasos guardados en bot:events lleguen a Upstash antes de cerrar la función serverless
    await flushEventWrites();
  }
}

