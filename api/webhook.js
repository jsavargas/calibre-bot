import crypto from 'node:crypto';
import { BOT_VERSION, handleUpdate, logError, logInfo } from '../bot.js';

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
    logInfo('webhook_healthcheck', { method, version: BOT_VERSION });
    return jsonResponse({ ok: true, service: 'calibre-bot', version: BOT_VERSION });
  }

  if (method !== 'POST') {
    logInfo('webhook_method_not_allowed', { method });
    return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405);
  }

  const secret = process.env.WEBHOOK_SECRET;
  const got = request.headers.get('x-telegram-bot-api-secret-token');
  logInfo('webhook_post_received', {
    has_secret_config: Boolean(secret),
    has_secret_header: Boolean(got),
    content_type: request.headers.get('content-type') || undefined,
  });

  if (secret) {
    if (!isValidSecret(got, secret)) {
      logInfo('webhook_unauthorized', {
        reason: 'secret_token_mismatch',
        got_length: got ? got.length : 0,
        expected_length: secret.length,
      });
      return jsonResponse({ ok: false, error: 'unauthorized' }, 401);
    }
  }

  let update;
  try {
    update = await request.json();
  } catch (err) {
    logError('webhook_invalid_json', {}, err);
    return jsonResponse({ ok: false, error: 'invalid_json' }, 400);
  }

  if (!update || typeof update !== 'object' || Array.isArray(update)) {
    logInfo('webhook_invalid_payload', { payload_type: typeof update });
    return jsonResponse({ ok: false, error: 'invalid_json' }, 400);
  }

  const started = Date.now();
  try {
    await handleUpdate(update);
    logInfo('webhook_done', { update_id: update.update_id, status: 200, duration_ms: Date.now() - started });
  } catch (err) {
    // Devolvemos 200 igualmente para que Telegram no reintente en bucle el update.
    logError('webhook_process_error', { update_id: update.update_id, duration_ms: Date.now() - started }, err);
  }

  return jsonResponse({ ok: true });
}

export default {
  fetch: handleFetch,
};
