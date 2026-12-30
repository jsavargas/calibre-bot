import asyncio
import json
import logging
import os
import sys
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import bot  # noqa: E402

LOG = logging.getLogger("webhook")
LOG.setLevel(logging.INFO)
if not LOG.handlers:
    _h = logging.StreamHandler()
    _h.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s %(message)s"))
    LOG.addHandler(_h)
LOG.propagate = False

SECRET_HEADER = "X-Telegram-Bot-Api-Secret-Token"


class handler(BaseHTTPRequestHandler):
    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        self._send_json(200, {"ok": True, "service": "calibre-bot", "version": bot.BOT_VERSION})

    def do_POST(self) -> None:
        secret = os.getenv("WEBHOOK_SECRET")
        if secret and self.headers.get(SECRET_HEADER) != secret:
            self._send_json(401, {"ok": False, "error": "unauthorized"})
            return

        try:
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length else b""
            data = json.loads(raw.decode("utf-8"))
            if not isinstance(data, dict):
                raise ValueError("El cuerpo JSON debe ser un objeto")
        except (ValueError, UnicodeDecodeError) as exc:
            self._send_json(400, {"ok": False, "error": f"JSON inválido: {exc}"})
            return

        try:
            asyncio.run(bot.process_webhook_update(data))
        except Exception as exc:
            # Devolvemos 200 para que Telegram no reintente en bucle un update fallido.
            LOG.error("webhook process_error=%s", type(exc).__name__, exc_info=True)

        self._send_json(200, {"ok": True})

    def log_message(self, fmt: str, *args) -> None:
        LOG.info("http " + fmt, *args)
