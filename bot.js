import { Redis } from '@upstash/redis';

export const BOT_VERSION = '0.0.0013';
export const AUTHOR_LIMIT = 30;
export const MAX_REPLY_CHARS = 3800;

let redis = null;

export const WELCOME_MESSAGE =
  '¡Hola! Bienvenido al bot.\n' +
  'Usa /id para obtener el chat ID y tu user ID.\n' +
  'Usa /version para ver la versión.\n' +
  'Usa /count para ver cuántos EPUBs se subieron.\n' +
  'Usa /autor para elegir un autor y /ax<id> para ver sus libros.\n' +
  'Usa /bm<id> para descargar la portada y el EPUB.';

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
// Consultas a Upstash Redis y normalización
//
// Estructura de claves (la escribe upload):
//   books:ids                  Set de message_id con estado='ok'
//   book:{message_id}          JSON del libro (calibre_id, titulo, chat_id, ...)
//   authors                    Hash campo author_id -> { id, nombre, normalizado }
//   author:{author_id}:books   Set de message_id de ese autor (estado='ok')
// ---------------------------------------------------------------------------

export function normalizeAuthor(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();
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
  const p = getRedis().pipeline();
  for (const a of authors) p.scard(`author:${a.id}:books`);
  const counts = await p.exec();
  return authors.map((a, i) => ({
    id: Number(a.id),
    nombre: a.nombre,
    normalizado: a.normalizado,
    total: Number(counts[i] || 0),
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
  } else {
    const fields = await r.hrandfield('authors', limit);
    const list = Array.isArray(fields) ? fields : fields ? [fields] : [];
    if (list.length > 0) {
      const p = r.pipeline();
      for (const f of list) p.hget('authors', String(f));
      const results = await p.exec();
      selected = results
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
