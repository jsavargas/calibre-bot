import { Redis } from '@upstash/redis';

export const BOT_VERSION = '0.0.0014';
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

export function logInfo(event, fields = {}) {
  console.log(JSON.stringify({ level: 'info', event, ...cleanFields(fields) }));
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
    logError('telegram_api_error', {
      ...ctx,
      duration_ms: Date.now() - started,
      http_status: resp.status,
      telegram_error_code: data?.error_code,
      description: desc,
      parameters: data?.parameters || undefined,
    });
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
    logInfo('authors_filter_detail', { tokens: tokens.length, hash_fields: Object.keys(all).length });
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

async function startCommand(chatId, userId) {
  await sendMessage(chatId, WELCOME_MESSAGE);
  logInfo('command_ok', { command: 'start', chat_id: chatId, user_id: userId });
}

async function idCommand(chatId, userId) {
  await sendMessage(chatId, `Chat ID: ${chatId}\nUser ID: ${userId}`);
  logInfo('command_ok', { command: 'id', chat_id: chatId, user_id: userId });
}

async function versionCommand(chatId, userId) {
  await sendMessage(chatId, `Versión: ${BOT_VERSION}`);
  logInfo('command_ok', { command: 'version', chat_id: chatId, user_id: userId, version: BOT_VERSION });
}

async function countCommand(chatId, userId) {
  const t0 = Date.now();
  try {
    const total = await countEpubs();
    await sendMessage(chatId, `EPUBs subidos a Telegram: ${total}`);
    logInfo('command_ok', { command: 'count', chat_id: chatId, user_id: userId, total, db_ms: Date.now() - t0 });
  } catch (err) {
    logError('command_error', { command: 'count', step: 'upstash_scard', chat_id: chatId, user_id: userId }, err);
    await sendMessage(chatId, 'No pude leer el contador.');
  }
}

async function autorCommand(chatId, userId, query) {
  const t0 = Date.now();
  try {
    const authors = await listAuthors(query || null);
    logInfo('autor_query', { chat_id: chatId, user_id: userId, query: query || null, shown: authors.length, db_ms: Date.now() - t0 });
    if (authors.length === 0) {
      await sendMessage(chatId, query ? `No encontré autores para '${query}'.` : 'No hay autores registrados todavía.');
      return;
    }
    const header = query ? `Seleccione un Autor (${query}):` : 'Seleccione un Autor:';
    await sendMessage(chatId, formatAuthorList(header, authors));
  } catch (err) {
    logError('command_error', { command: 'autor', step: 'upstash_listAuthors', chat_id: chatId, user_id: userId, query }, err);
    await sendMessage(chatId, 'No pude leer los autores.');
  }
}

async function axCommand(chatId, userId, authorId) {
  const t0 = Date.now();
  try {
    const { name, books } = await authorBooks(authorId);
    logInfo('ax_query', { chat_id: chatId, user_id: userId, author_id: authorId, author_found: name !== null, books: books.length, db_ms: Date.now() - t0 });
    if (name === null) {
      await sendMessage(chatId, 'No encontré ese autor.');
    } else if (books.length === 0) {
      await sendMessage(chatId, `${name} no tiene libros subidos.`);
    } else {
      await sendMessage(chatId, formatAuthorBooks(authorId, name, books));
    }
  } catch (err) {
    logError('command_error', { command: 'ax', step: 'upstash_authorBooks', chat_id: chatId, user_id: userId, author_id: authorId }, err);
    await sendMessage(chatId, 'No pude leer los libros del autor.');
  }
}

async function bmCommand(chatId, userId, messageId) {
  const t0 = Date.now();
  let book;
  try {
    book = await findBookByMessageId(messageId);
  } catch (err) {
    logError('command_error', { command: 'bm', step: 'upstash_get_book', chat_id: chatId, user_id: userId, message_id: messageId }, err);
    await sendMessage(chatId, 'No pude leer el libro.');
    return;
  }
  if (!book || book.messageId === null || book.chatId === null) {
    logInfo('bm_not_found', { chat_id: chatId, user_id: userId, message_id: messageId });
    await sendMessage(chatId, 'No encontré ese libro.');
    return;
  }

  const { chatId: groupChatId, messageId: storedId, titulo } = book;
  const coverId = book.coverMessageId || (storedId > 1 ? storedId - 1 : null);
  let coverOk = false;

  logInfo('bm_start', {
    chat_id: chatId,
    user_id: userId,
    source_chat_id: groupChatId,
    message_id: storedId,
    cover_id: coverId,
    title: titulo,
  });

  if (coverId) {
    try {
      await copyMessage(chatId, groupChatId, coverId);
      coverOk = true;
    } catch (err) {
      logError('bm_cover_failed_continue_with_epub', {
        chat_id: chatId,
        source_chat_id: groupChatId,
        message_id: storedId,
        cover_id: coverId,
      }, err);
    }
  }

  try {
    await copyMessage(chatId, groupChatId, storedId);
  } catch (err) {
    logError('bm_epub_failed', {
      command: 'bm',
      chat_id: chatId,
      user_id: userId,
      source_chat_id: groupChatId,
      message_id: storedId,
      cover_id: coverId,
      cover_ok: coverOk,
    }, err);
    await sendMessage(chatId, 'No pude recuperar el libro de Telegram.');
    return;
  }

  logInfo('bm_ok', {
    chat_id: chatId,
    user_id: userId,
    source_chat_id: groupChatId,
    message_id: storedId,
    cover_id: coverId,
    cover_ok: coverOk,
    duration_ms: Date.now() - t0,
  });
}

async function addGroupCommand(chat, userId) {
  const type = chat.type || '';
  logInfo('addgroup_attempt', { chat_id: chat.id, chat_type: type, chat_title: chat.title, user_id: userId });
  if (type !== 'group' && type !== 'supergroup') {
    logInfo('addgroup_rejected', { chat_id: chat.id, chat_type: type, reason: 'chat_is_not_a_group' });
    await sendMessage(
      chat.id,
      'Este comando solo se puede usar dentro de un grupo. Escribe /addgroup en el grupo que quieras autorizar.'
    );
    return;
  }
  try {
    const added = await getRedis().sadd(ALLOWED_GROUPS_KEY, String(chat.id));
    logInfo('addgroup_ok', { chat_id: chat.id, chat_type: type, chat_title: chat.title, user_id: userId, was_new: Number(added) === 1 });
  } catch (err) {
    logError('command_error', { command: 'addgroup', step: 'upstash_sadd_allowed_groups', chat_id: chat.id, user_id: userId }, err);
    await sendMessage(chat.id, 'No pude guardar el grupo en Upstash. Revisa los logs de Vercel.');
    return;
  }
  const title = chat.title ? ` (${chat.title})` : '';
  await sendMessage(
    chat.id,
    `Grupo autorizado${title} (ID: ${chat.id}).\n` +
      'Los miembros de este grupo ya pueden consultar libros (/count, /autor, /ax<id>) y descargarlos (/bm<id>).'
  );
}

async function delGroupCommand(chat, userId) {
  logInfo('delgroup_attempt', { chat_id: chat.id, chat_type: chat.type, chat_title: chat.title, user_id: userId });
  try {
    const removed = await getRedis().srem(ALLOWED_GROUPS_KEY, String(chat.id));
    logInfo('delgroup_ok', { chat_id: chat.id, chat_type: chat.type, chat_title: chat.title, user_id: userId, was_present: Number(removed) === 1 });
  } catch (err) {
    logError('command_error', { command: 'delgroup', step: 'upstash_srem_allowed_groups', chat_id: chat.id, user_id: userId }, err);
    await sendMessage(chat.id, 'No pude quitar el grupo en Upstash. Revisa los logs de Vercel.');
    return;
  }
  const title = chat.title ? ` (${chat.title})` : '';
  await sendMessage(
    chat.id,
    `Grupo eliminado de la lista de autorizados${title} (ID: ${chat.id}).\n` +
      'Solo el ADMIN podrá seguir usando los comandos aquí.'
  );
}

// ---------------------------------------------------------------------------
// Punto de entrada compartido (webhook en Vercel y polling en local)
// ---------------------------------------------------------------------------

export async function handleUpdate(update) {
  const updateId = update?.update_id;
  const message = update?.message || update?.edited_message;
  if (!message || !message.chat) {
    logInfo('update_ignored', { update_id: updateId, reason: 'no_message_or_chat' });
    return;
  }

  const chatId = message.chat.id;
  const chatType = message.chat.type;
  const userId = message.from ? message.from.id : null;
  const text = typeof message.text === 'string' ? message.text : null;

  logInfo('update_received', {
    update_id: updateId,
    chat_id: chatId,
    chat_type: chatType,
    chat_title: message.chat.title,
    user_id: userId,
    text: text !== null ? text.slice(0, 120) : null,
  });

  if (text === null) {
    logInfo('update_ignored', { update_id: updateId, chat_id: chatId, reason: 'message_without_text' });
    return;
  }

  let action = null;
  let numArg = 0;
  let argsText = '';

  const axMatch = /^\/ax(\d+)(?:@\w+)?(?:\s|$)/.exec(text);
  const bmMatch = /^\/bm(\d+)(?:@\w+)?(?:\s|$)/.exec(text);
  const cmdMatch = /^\/([A-Za-z0-9_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text);

  if (axMatch) {
    action = 'ax';
    numArg = Number(axMatch[1]);
  } else if (bmMatch) {
    action = 'bm';
    numArg = Number(bmMatch[1]);
  } else if (cmdMatch) {
    action = cmdMatch[1].toLowerCase();
    argsText = (cmdMatch[2] || '').trim();
  } else {
    logInfo('update_ignored', { update_id: updateId, chat_id: chatId, reason: 'not_a_command_format', text: text.slice(0, 80) });
    return;
  }

  try {
    getAdminId();
    getToken();
  } catch (err) {
    logError('config_error', { chat_id: chatId, update_id: updateId }, err);
    throw err;
  }

  const isAdmin = userId !== null && userId === getAdminId();

  // Gestión de grupos: exclusiva del ADMIN aunque el chat esté autorizado.
  if (action === 'addgroup' || action === 'delgroup') {
    if (!isAdmin) {
      logInfo('auth_denied', { chat_id: chatId, chat_type: chatType, user_id: userId, action, reason: 'only_admin_can_manage_groups' });
      await sendMessage(chatId, 'No autorizado.');
      return;
    }
    if (action === 'addgroup') {
      await addGroupCommand(message.chat, userId);
    } else {
      await delGroupCommand(message.chat, userId);
    }
    return;
  }

  // Resto de comandos (consulta/descarga): ADMIN en cualquier chat, o cualquier
  // miembro dentro de un grupo autorizado con /addgroup.
  if (!isAdmin) {
    let groupAllowed = false;
    let groupCheckFailed = false;
    try {
      groupAllowed = await isAllowedGroup(chatId);
    } catch (err) {
      groupCheckFailed = true;
      logError('group_auth_redis_error', { chat_id: chatId, user_id: userId, action }, err);
    }
    if (!groupAllowed) {
      logInfo('auth_denied', {
        chat_id: chatId,
        chat_type: chatType,
        user_id: userId,
        action,
        reason: groupCheckFailed ? 'redis_error_checking_allowed_groups' : 'not_admin_and_chat_not_in_allowed_groups',
      });
      await sendMessage(chatId, 'No autorizado.');
      return;
    }
  }

  logInfo('auth_ok', { chat_id: chatId, chat_type: chatType, user_id: userId, via: isAdmin ? 'admin' : 'allowed_group', action });

  switch (action) {
    case 'ax':
      await axCommand(chatId, userId, numArg);
      break;
    case 'bm':
      await bmCommand(chatId, userId, numArg);
      break;
    case 'start':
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
      await autorCommand(chatId, userId, argsText);
      break;
    default:
      logInfo('unknown_command', { chat_id: chatId, user_id: userId, action, text: text.slice(0, 120) });
      break;
  }
}
