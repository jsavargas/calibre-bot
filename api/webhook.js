import crypto from 'node:crypto';
import { BOT_VERSION, handleUpdate } from '../bot.js';

export default async function handler(req, res) {
  if (req.method === 'GET') {
    res.status(200).json({ ok: true, service: 'calibre-bot', version: BOT_VERSION });
    return;
  }

  if (req.method !== 'POST') {
    res.status(405).json({ ok: false, error: 'method_not_allowed' });
    return;
  }

  const secret = process.env.WEBHOOK_SECRET;
  if (secret) {
    const got = String(req.headers['x-telegram-bot-api-secret-token'] || '');
    const a = Buffer.from(got);
    const b = Buffer.from(secret);
    const valid = a.length === b.length && crypto.timingSafeEqual(a, b);
    if (!valid) {
      res.status(401).json({ ok: false, error: 'unauthorized' });
      return;
    }
  }

  let update = req.body;
  if (typeof update === 'string' || Buffer.isBuffer(update)) {
    try {
      update = JSON.parse(update.toString());
    } catch {
      update = null;
    }
  }
  if (!update || typeof update !== 'object' || Array.isArray(update)) {
    res.status(400).json({ ok: false, error: 'invalid_json' });
    return;
  }

  try {
    await handleUpdate(update);
  } catch (err) {
    // Devolvemos 200 igualmente para que Telegram no reintente en bucle el update.
    console.error('webhook process_error:', err?.name || 'Error', err?.message || err);
  }

  res.status(200).json({ ok: true });
}
