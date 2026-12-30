import crypto from 'node:crypto';
import { BOT_VERSION, handleUpdate } from '../bot.js';

function jsonResponse(payload, status = 200) {
  return Response.json(payload, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

function isValidSecret(got, expected) {
  const a = Buffer.from(String(got || ''));
  const b = Buffer.from(String(expected || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function handleFetch(request) {
  const method = request.method.toUpperCase();

  if (method === 'GET' || method === 'HEAD') {
    return jsonResponse({ ok: true, service: 'calibre-bot', version: BOT_VERSION });
  }

  if (method !== 'POST') {
    return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405);
  }

  const secret = process.env.WEBHOOK_SECRET;
  if (secret) {
    const got = request.headers.get('x-telegram-bot-api-secret-token');
    if (!isValidSecret(got, secret)) {
      return jsonResponse({ ok: false, error: 'unauthorized' }, 401);
    }
  }

  let update;
  try {
    update = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: 'invalid_json' }, 400);
  }

  if (!update || typeof update !== 'object' || Array.isArray(update)) {
    return jsonResponse({ ok: false, error: 'invalid_json' }, 400);
  }

  try {
    await handleUpdate(update);
  } catch (err) {
    // Devolvemos 200 igualmente para que Telegram no reintente en bucle el update.
    console.error('webhook process_error:', err?.name || 'Error', err?.message || err);
  }

  return jsonResponse({ ok: true });
}

export default {
  fetch: handleFetch,
};
