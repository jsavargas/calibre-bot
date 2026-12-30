import pg from 'pg';

export const BOT_VERSION = '0.0.0012';
export const AUTHOR_LIMIT = 30;
export const MAX_REPLY_CHARS = 3800;

const { Pool } = pg;
let pool = null;

export const WELCOME_MESSAGE =
  '¡Hola! Bienvenido al bot.\n' +
  'Usa /id para obtener el chat ID y tu user ID.\n' +
  'Usa /version para ver la versión.\n' +
  'Usa /count para ver cuántos EPUBs se subieron.\n' +
  'Usa /autor para elegir un autor y /ax<id> para ver sus libros.\n' +
  'Usa /bm<id> para descargar la portada y el EPUB.';

// ---------------------------------------------------------------------------
// Configuración y base de datos (Postgres en la nube)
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

export function pgDsn() {
  return process.env.DATABASE_URL || process.env.POSTGRES_URL || null;
}

function getPool() {
  if (!pool) {
    const dsn = pgDsn();
    if (!dsn) {
      throw new Error('La variable DATABASE_URL (o POSTGRES_URL) no está definida');
    }
    const isLocal = /@(localhost|127\.0\.0\.1)(:|\/)/.test(dsn);
    pool = new Pool({
      connectionString: dsn,
      max: 2,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 10_000,
      // En la nube ciframos siempre (Neon/Supabase/poolers); en local sin SSL.
      ssl: isLocal ? false : { rejectUnauthorized: false },
    });
    pool.on('error', (err) => {
      console.error('pg pool error:', err?.message || err);
    });
  }
  return pool;
}

export async function closeDb() {
  if (pool) {
    const p = pool;
    pool = null;
    await p.end();
  }
}

async function queryRows(sql, params = []) {
  const result = await getPool().query(sql, params);
  return result.rows;
}

// ---------------------------------------------------------------------------
// API de Telegram (HTTP directo, sin dependencias externas)
// ---------------------------------------------------------------------------

export async function callTelegram(method, payload) {
  const token = getToken();
  const resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(25_000),
  });
  const data = await resp.json().catch(() => null);
  if (!resp.ok || !data || data.ok !== true) {
    const desc = data?.description || `HTTP ${resp.status}`;
    throw new Error(`Telegram ${method}: ${desc}`);
  }
  return data.result;
}

export function sendMessage(chatId, text) {
  return callTelegram('sendMessage', { chat_id: chatId, text });
}

function copyMessage(targetChatId, fromChatId, messageId) {
  return callTelegram('copyMessage', {
    chat_id: targetChatId,
    from_chat_id: fromChatId,
    message_id: messageId,
  });
}

// ---------------------------------------------------------------------------
// Consultas a Postgres y normalización
// ---------------------------------------------------------------------------

export function normalizeAuthor(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();
}

export async function countEpubs() {
  const rows = await queryRows("SELECT COUNT(*) AS total FROM books WHERE estado = 'ok'");
  return rows.length ? Number(rows[0].total) : 0;
}

export async function findBookByMessageId(messageId) {
  const rows = await queryRows(
    "SELECT chat_id, message_id, cover_message_id, titulo FROM books WHERE message_id = $1 AND estado = 'ok'",
    [messageId],
  );
  if (rows.length === 0) return null;
  const r = rows[0];
  return {
    chatId: r.chat_id !== null ? Number(r.chat_id) : null,
    messageId: r.message_id !== null ? Number(r.message_id) : null,
    coverMessageId: r.cover_message_id !== null ? Number(r.cover_message_id) : null,
    titulo: r.titulo,
  };
}

function sampleRandom(items, limit) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, limit);
}

export async function listAuthors(query = null, limit = AUTHOR_LIMIT) {
  let sql = `
    SELECT a.id, a.nombre, a.normalizado, COUNT(b.calibre_id) AS total
      FROM autores a
      JOIN libros_autores la ON la.autor_id = a.id
      JOIN books b ON b.calibre_id = la.calibre_id AND b.estado = 'ok'
  `;
  const params = [];
  if (query) {
    const tokens = [...new Set(normalizeAuthor(query).match(/[\p{L}\p{N}_]+/gu) || [])].sort();
    if (tokens.length === 0) return [];
    sql += ' WHERE ' + tokens.map((_, i) => `a.normalizado LIKE $${i + 1}`).join(' AND ');
    for (const token of tokens) params.push(`%${token}%`);
  }
  sql += ' GROUP BY a.id, a.nombre, a.normalizado ORDER BY a.normalizado';

  const raw = await queryRows(sql, params);
  const rows = raw.map((r) => ({
    id: Number(r.id),
    nombre: r.nombre,
    normalizado: r.normalizado,
    total: Number(r.total),
  }));

  if (query) return rows.slice(0, limit);
  const sampled = sampleRandom(rows, limit);
  sampled.sort((a, b) => a.normalizado.localeCompare(b.normalizado, 'es'));
  return sampled;
}

export async function authorBooks(authorId) {
  const authors = await queryRows('SELECT nombre FROM autores WHERE id = $1', [authorId]);
  if (authors.length === 0) return { name: null, books: [] };

  const raw = await queryRows(
    `
    SELECT b.calibre_id, b.titulo, b.serie, b.fecha, b.message_id
      FROM libros_autores la
      JOIN books b ON b.calibre_id = la.calibre_id AND b.estado = 'ok'
     WHERE la.autor_id = $1
    `,
    [authorId],
  );
  const books = raw.map((b) => ({
    calibreId: Number(b.calibre_id),
    titulo: b.titulo,
    serie: b.serie,
    fecha: b.fecha,
    messageId: b.message_id !== null ? Number(b.message_id) : null,
  }));
  books.sort((a, b) => {
    const na = normalizeAuthor(a.titulo || '');
    const nb = normalizeAuthor(b.titulo || '');
    if (na < nb) return -1;
    if (na > nb) return 1;
    return a.calibreId - b.calibreId;
  });
  return { name: authors[0].nombre, books };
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
  let text = `Seleccione un libro para descargar: /tdax${authorId} (TODO)`;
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
// Comandos
// ---------------------------------------------------------------------------

async function startCommand(chatId) {
  await sendMessage(chatId, WELCOME_MESSAGE);
}

async function idCommand(chatId, userId) {
  console.log(`command=id chat_id=${chatId} user_id=${userId}`);
  await sendMessage(chatId, `Chat ID: ${chatId}\nUser ID: ${userId}`);
}

async function versionCommand(chatId, userId) {
  console.log(`command=version chat_id=${chatId} user_id=${userId}`);
  await sendMessage(chatId, `Versión: ${BOT_VERSION}`);
}

async function countCommand(chatId, userId) {
  try {
    const total = await countEpubs();
    console.log(`command=count chat_id=${chatId} user_id=${userId} total=${total}`);
    await sendMessage(chatId, `EPUBs subidos a Telegram: ${total}`);
  } catch (err) {
    console.error(`command=count error=${err?.name || 'Error'} ${err?.message || err}`);
    await sendMessage(chatId, 'No pude leer el contador.');
  }
}

async function autorCommand(chatId, userId, query) {
  try {
    const authors = await listAuthors(query || null);
    console.log(`command=autor chat_id=${chatId} user_id=${userId} query=${query} shown=${authors.length}`);
    if (authors.length === 0) {
      await sendMessage(chatId, query ? `No encontré autores para '${query}'.` : 'No hay autores registrados todavía.');
      return;
    }
    const header = query ? `Seleccione un Autor (${query}):` : 'Seleccione un Autor:';
    await sendMessage(chatId, formatAuthorList(header, authors));
  } catch (err) {
    console.error(`command=autor error=${err?.name || 'Error'} ${err?.message || err}`);
    await sendMessage(chatId, 'No pude leer los autores.');
  }
}

async function axCommand(chatId, userId, authorId) {
  try {
    const { name, books } = await authorBooks(authorId);
    console.log(`command=ax chat_id=${chatId} user_id=${userId} author_id=${authorId} books=${books.length}`);
    if (name === null) {
      await sendMessage(chatId, 'No encontré ese autor.');
    } else if (books.length === 0) {
      await sendMessage(chatId, `${name} no tiene libros subidos.`);
    } else {
      await sendMessage(chatId, formatAuthorBooks(authorId, name, books));
    }
  } catch (err) {
    console.error(`command=ax error=${err?.name || 'Error'} ${err?.message || err}`);
    await sendMessage(chatId, 'No pude leer los libros del autor.');
  }
}

async function bmCommand(chatId, userId, messageId) {
  let book;
  try {
    book = await findBookByMessageId(messageId);
  } catch (err) {
    console.error(`command=bm db_error=${err?.name || 'Error'} message_id=${messageId} ${err?.message || err}`);
    await sendMessage(chatId, 'No pude leer el libro.');
    return;
  }
  if (!book || book.messageId === null || book.chatId === null) {
    await sendMessage(chatId, 'No encontré ese libro.');
    return;
  }

  const { chatId: groupChatId, messageId: storedId, titulo } = book;
  const coverId = book.coverMessageId || (storedId > 1 ? storedId - 1 : null);

  if (coverId) {
    try {
      await copyMessage(chatId, groupChatId, coverId);
    } catch (err) {
      console.warn(`command=bm sin_portada message_id=${storedId} cover_id=${coverId} error=${err?.message || err}`);
    }
  }

  try {
    await copyMessage(chatId, groupChatId, storedId);
  } catch (err) {
    console.error(`command=bm telegram_error message_id=${storedId} error=${err?.message || err}`);
    await sendMessage(chatId, 'No pude recuperar el libro de Telegram.');
    return;
  }

  console.log(`command=bm chat_id=${chatId} user_id=${userId} message_id=${storedId} cover_id=${coverId} title=${titulo}`);
}

// ---------------------------------------------------------------------------
// Punto de entrada compartido (webhook en Vercel y polling en local)
// ---------------------------------------------------------------------------

export async function handleUpdate(update) {
  const message = update?.message || update?.edited_message;
  if (!message || typeof message.text !== 'string' || !message.chat) return;

  const chatId = message.chat.id;
  const userId = message.from ? message.from.id : null;
  const text = message.text;
  const adminId = getAdminId();

  if (userId === null || userId !== adminId) {
    await sendMessage(chatId, 'No autorizado.');
    return;
  }

  const axMatch = /^\/ax(\d+)(?:@\w+)?(?:\s|$)/.exec(text);
  if (axMatch) {
    await axCommand(chatId, userId, Number(axMatch[1]));
    return;
  }

  const bmMatch = /^\/bm(\d+)(?:@\w+)?(?:\s|$)/.exec(text);
  if (bmMatch) {
    await bmCommand(chatId, userId, Number(bmMatch[1]));
    return;
  }

  const cmdMatch = /^\/([A-Za-z0-9_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text);
  if (!cmdMatch) return;

  const cmd = cmdMatch[1].toLowerCase();
  const args = (cmdMatch[2] || '').trim();

  switch (cmd) {
    case 'start':
      console.log(`command=start chat_id=${chatId} user_id=${userId}`);
      await startCommand(chatId, userId);
      break;
    case 'id':
      await idCommand(chatId, userId);
      break;
    case 'version':
      await versionCommand(chatId, userId);
      break;
    case 'count':
      await countCommand(chatId, userId);
      break;
    case 'autor':
      await autorCommand(chatId, userId, args);
      break;
    default:
      break;
  }
}
