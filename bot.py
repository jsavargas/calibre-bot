import asyncio
import logging
import os
import random
import re
import sqlite3
import unicodedata
from functools import wraps
from pathlib import Path

from telegram import Update
from telegram.error import TelegramError
from telegram.ext import ApplicationBuilder, CommandHandler, ContextTypes, MessageHandler, filters

BOT_VERSION = "0.0.0010"
AUTHOR_LIMIT = 30
AUTHOR_SPLIT_RE = re.compile(r"\s*(?:,|&|;)\s*")
MAX_REPLY_CHARS = 3800

LOG = logging.getLogger("bot")
LOG.setLevel(logging.INFO)
LOG.propagate = False
if not LOG.handlers:
    _handler = logging.StreamHandler()
    _handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s %(message)s"))
    LOG.addHandler(_handler)

_author_index_checked = False

WELCOME_MESSAGE = (
    "¡Hola! Bienvenido al bot.\n"
    "Usa /id para obtener el chat ID y tu user ID.\n"
    "Usa /version para ver la versión.\n"
    "Usa /count para ver cuántos EPUBs se subieron.\n"
    "Usa /autor para elegir un autor y /ax<id> para ver sus libros.\n"
    "Usa /bm<id> para descargar la portada y el EPUB."
)


# ---------------------------------------------------------------------------
# Configuración y base de datos (Postgres en la nube o SQLite local)
# ---------------------------------------------------------------------------

def get_admin_id() -> int:
    value = os.getenv("admin")
    if not value:
        raise RuntimeError("La variable de entorno admin no está definida")
    try:
        return int(value)
    except ValueError as exc:
        raise RuntimeError("La variable de entorno admin debe ser numérica") from exc


def pg_dsn() -> str | None:
    return os.getenv("DATABASE_URL") or os.getenv("POSTGRES_URL")


def local_db_path() -> str:
    return os.getenv("LOCAL_DB", "./data/library.db")


def calibre_db_path() -> str:
    return os.getenv("CALIBRE_DB", "/calibre-web/metadata.db")


def _ph() -> str:
    return "%s" if pg_dsn() else "?"


def _sqlite_query(sql: str, params: tuple = ()) -> list[dict]:
    con = sqlite3.connect(local_db_path(), timeout=30)
    con.row_factory = sqlite3.Row
    try:
        return [dict(row) for row in con.execute(sql, params).fetchall()]
    finally:
        con.close()


async def db_fetchall(sql: str, params: tuple = ()) -> list[dict]:
    if pg_dsn():
        import psycopg
        from psycopg.rows import dict_row

        async with await psycopg.AsyncConnection.connect(
            pg_dsn(),
            autocommit=True,
            prepare_threshold=None,
            row_factory=dict_row,
        ) as conn:
            async with conn.cursor() as cur:
                await cur.execute(sql, params)
                return [dict(row) for row in await cur.fetchall()]
    return _sqlite_query(sql, params)


async def db_fetchone(sql: str, params: tuple = ()) -> dict | None:
    rows = await db_fetchall(sql, params)
    return rows[0] if rows else None


# ---------------------------------------------------------------------------
# Índice de autores (solo modo SQLite local; en Postgres lo escribe el uploader)
# ---------------------------------------------------------------------------

def normalize_author(value: str) -> str:
    decomposed = unicodedata.normalize("NFKD", value or "")
    return "".join(c for c in decomposed if not unicodedata.combining(c)).casefold()


def split_authors(value: str | None) -> list[str]:
    if not value:
        return []
    return [part.strip() for part in AUTHOR_SPLIT_RE.split(value) if part.strip()]


def ensure_author_index_sqlite() -> None:
    global _author_index_checked
    if _author_index_checked:
        return

    local_path = local_db_path()
    calibre_path = calibre_db_path()
    con = sqlite3.connect(local_path, timeout=30)
    try:
        con.execute(
            """
            CREATE TABLE IF NOT EXISTS autores (
                id INTEGER PRIMARY KEY,
                nombre TEXT NOT NULL,
                normalizado TEXT NOT NULL
            )
            """
        )
        con.execute("CREATE INDEX IF NOT EXISTS idx_autores_normalizado ON autores(normalizado)")
        con.execute(
            """
            CREATE TABLE IF NOT EXISTS libros_autores (
                calibre_id INTEGER NOT NULL,
                autor_id INTEGER NOT NULL,
                PRIMARY KEY (calibre_id, autor_id)
            )
            """
        )
        con.execute("CREATE INDEX IF NOT EXISTS idx_libros_autores_autor ON libros_autores(autor_id)")
        con.execute(
            "CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
        )
        ready = con.execute(
            "SELECT value FROM sync_state WHERE key = 'author_index_built'"
        ).fetchone()
        if ready and ready[0] == "1":
            _author_index_checked = True
            return

        has_books = con.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'books'"
        ).fetchone()
        if not has_books or not Path(calibre_path).exists():
            con.commit()
            _author_index_checked = True
            return

        cal = sqlite3.connect(f"file:{calibre_path}?mode=ro", uri=True)
        try:
            cal_authors = {
                normalize_author(name): (aid, name)
                for aid, name in cal.execute("SELECT id, name FROM authors").fetchall()
            }
        finally:
            cal.close()

        rows = con.execute(
            "SELECT calibre_id, autor FROM books WHERE autor IS NOT NULL AND TRIM(autor) <> ''"
        ).fetchall()
        for calibre_id, autor in rows:
            for name in split_authors(autor):
                found = cal_authors.get(normalize_author(name))
                if found is None:
                    continue
                author_id = found[0]
                con.execute(
                    "INSERT OR IGNORE INTO autores(id, nombre, normalizado) VALUES (?, ?, ?)",
                    (author_id, name, normalize_author(name)),
                )
                con.execute(
                    "INSERT OR IGNORE INTO libros_autores(calibre_id, autor_id) VALUES (?, ?)",
                    (calibre_id, author_id),
                )
        con.execute(
            "INSERT INTO sync_state(key, value) VALUES ('author_index_built', '1') "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
        )
        con.commit()
        _author_index_checked = True
    finally:
        con.close()


async def count_epubs() -> int:
    row = await db_fetchone("SELECT COUNT(*) AS total FROM books WHERE estado = 'ok'")
    return int(row["total"]) if row else 0


async def find_book_by_message_id(message_id: int):
    row = await db_fetchone(
        f"SELECT chat_id, message_id, cover_message_id, titulo FROM books "
        f"WHERE message_id = {_ph()} AND estado = 'ok'",
        (message_id,),
    )
    if row is None:
        return None
    return (row["chat_id"], row["message_id"], row["cover_message_id"], row["titulo"])


async def list_authors(query: str | None = None, limit: int = AUTHOR_LIMIT):
    if not pg_dsn():
        ensure_author_index_sqlite()
    ph = _ph()
    sql = f"""
        SELECT a.id, a.nombre, a.normalizado, COUNT(b.calibre_id) AS total
          FROM autores a
          JOIN libros_autores la ON la.autor_id = a.id
          JOIN books b ON b.calibre_id = la.calibre_id AND b.estado = 'ok'
    """
    params: list = []
    if query:
        tokens = sorted(set(re.findall(r"\w+", normalize_author(query))))
        if not tokens:
            return []
        sql += " WHERE " + " AND ".join(f"a.normalizado LIKE {ph}" for _ in tokens)
        params.extend(f"%{token}%" for token in tokens)
    sql += " GROUP BY a.id, a.nombre, a.normalizado ORDER BY a.normalizado"

    rows = await db_fetchall(sql, tuple(params))
    if query:
        return rows[:limit]
    if len(rows) > limit:
        rows = random.sample(rows, limit)
    return sorted(rows, key=lambda row: row["normalizado"])


async def author_books(author_id: int):
    if not pg_dsn():
        ensure_author_index_sqlite()
    ph = _ph()
    author = await db_fetchone(f"SELECT nombre FROM autores WHERE id = {ph}", (author_id,))
    if author is None:
        return None, []
    books = await db_fetchall(
        f"""
        SELECT b.calibre_id, b.titulo, b.serie, b.fecha, b.message_id
          FROM libros_autores la
          JOIN books b ON b.calibre_id = la.calibre_id AND b.estado = 'ok'
         WHERE la.autor_id = {ph}
        """,
        (author_id,),
    )
    books.sort(key=lambda b: (normalize_author(b["titulo"] or ""), b["calibre_id"]))
    return author["nombre"], books


# ---------------------------------------------------------------------------
# Formato y comandos
# ---------------------------------------------------------------------------

def format_author_list(header: str, authors) -> str:
    text = header
    for index, author in enumerate(authors, 1):
        candidate = f"\n[{index}] 📚 {author['nombre']} ({author['total']}) /ax{author['id']}"
        if len(text) + len(candidate) > MAX_REPLY_CHARS:
            text += "\n... (recortado)"
            break
        text += candidate
    return text


def format_author_books(author_id: int, name: str, books) -> str:
    text = f"Seleccione un libro para descargar: /tdax{author_id} (TODO)"
    for index, book in enumerate(books, 1):
        titulo = book["titulo"] or "(sin título)"
        candidate = f"\n[{index}] 📚 {titulo} - {name} /bm{book['message_id']}"
        if len(text) + len(candidate) > MAX_REPLY_CHARS:
            text += "\n... (recortado)"
            break
        text += candidate
    return text


def admin_only(command):
    @wraps(command)
    async def wrapper(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
        user = update.effective_user
        if user is None or user.id != get_admin_id():
            await update.effective_message.reply_text("No autorizado.")
            return
        await command(update, context)

    return wrapper


@admin_only
async def start_command(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    LOG.info("command=start chat_id=%s user_id=%s", update.effective_chat.id, update.effective_user.id)
    await update.message.reply_text(WELCOME_MESSAGE)


@admin_only
async def id_command(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    chat = update.effective_chat
    user = update.effective_user
    chat_id = chat.id if chat else "desconocido"
    user_id = user.id if user else "desconocido"
    LOG.info("command=id chat_id=%s user_id=%s", chat_id, user_id)
    await update.message.reply_text(f"Chat ID: {chat_id}\nUser ID: {user_id}")


@admin_only
async def version_command(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    LOG.info("command=version chat_id=%s user_id=%s", update.effective_chat.id, update.effective_user.id)
    await update.message.reply_text(f"Versión: {BOT_VERSION}")


@admin_only
async def count_command(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    try:
        total = await count_epubs()
    except Exception as exc:
        LOG.error("command=count error=%s", type(exc).__name__)
        await update.message.reply_text("No pude leer el contador.")
        return
    LOG.info("command=count chat_id=%s user_id=%s total=%s", update.effective_chat.id, update.effective_user.id, total)
    await update.message.reply_text(f"EPUBs subidos a Telegram: {total}")


@admin_only
async def autor_command(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    query = " ".join(context.args or []).strip()
    try:
        authors = await list_authors(query or None)
        LOG.info(
            "command=autor chat_id=%s user_id=%s query=%s shown=%s",
            update.effective_chat.id,
            update.effective_user.id,
            query,
            len(authors),
        )
        if not authors:
            if query:
                await update.message.reply_text(f"No encontré autores para '{query}'.")
            else:
                await update.message.reply_text("No hay autores registrados todavía.")
            return
        header = f"Seleccione un Autor ({query}):" if query else "Seleccione un Autor:"
        await update.message.reply_text(format_author_list(header, authors))
    except Exception as exc:
        LOG.error("command=autor error=%s", type(exc).__name__)
        await update.message.reply_text("No pude leer los autores.")


@admin_only
async def ax_command(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    match = re.match(r"^/ax(\d+)(?:@\w+)?(?:\s|$)", update.effective_message.text or "")
    if not match:
        return
    author_id = int(match.group(1))
    try:
        name, books = await author_books(author_id)
        LOG.info(
            "command=ax chat_id=%s user_id=%s author_id=%s books=%s",
            update.effective_chat.id,
            update.effective_user.id,
            author_id,
            len(books),
        )
        if name is None:
            await update.message.reply_text("No encontré ese autor.")
        elif not books:
            await update.message.reply_text(f"{name} no tiene libros subidos.")
        else:
            await update.message.reply_text(format_author_books(author_id, name, books))
    except Exception as exc:
        LOG.error("command=ax error=%s", type(exc).__name__)
        await update.message.reply_text("No pude leer los libros del autor.")


@admin_only
async def bm_command(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    match = re.match(r"^/bm(\d+)(?:@\w+)?(?:\s|$)", update.effective_message.text or "")
    if not match:
        return
    message_id = int(match.group(1))
    try:
        book = await find_book_by_message_id(message_id)
    except Exception as exc:
        LOG.error("command=bm db_error=%s message_id=%s", type(exc).__name__, message_id)
        await update.message.reply_text("No pude leer el libro.")
        return
    if book is None:
        await update.message.reply_text("No encontré ese libro.")
        return

    group_chat_id, stored_id, cover_id, titulo = book
    target_chat_id = update.effective_chat.id
    cover_id = cover_id or (stored_id - 1 if stored_id > 1 else None)

    async def copy(mid: int):
        copied = await context.bot.copy_messages(
            chat_id=target_chat_id,
            from_chat_id=group_chat_id,
            message_ids=[mid],
        )
        if not copied:
            raise TelegramError(f"copy_messages vacío para {mid}")

    if cover_id:
        try:
            await copy(cover_id)
        except TelegramError as exc:
            LOG.warning(
                "command=bm sin_portada message_id=%s cover_id=%s error=%s",
                stored_id,
                cover_id,
                type(exc).__name__,
            )

    try:
        await copy(stored_id)
    except TelegramError as exc:
        LOG.error("command=bm telegram_error=%s message_id=%s", type(exc).__name__, stored_id)
        await update.message.reply_text("No pude recuperar el libro de Telegram.")
        return

    LOG.info(
        "command=bm chat_id=%s user_id=%s message_id=%s cover_id=%s title=%s",
        update.effective_chat.id,
        update.effective_user.id,
        stored_id,
        cover_id,
        titulo,
    )


# ---------------------------------------------------------------------------
# Registro de handlers: webhook (Vercel) o polling (local)
# ---------------------------------------------------------------------------

def register_handlers(application) -> None:
    application.add_handler(CommandHandler("start", start_command))
    application.add_handler(CommandHandler("id", id_command))
    application.add_handler(CommandHandler("version", version_command))
    application.add_handler(CommandHandler("count", count_command))
    application.add_handler(CommandHandler("autor", autor_command))
    application.add_handler(MessageHandler(filters.Regex(r"^/ax\d+"), ax_command))
    application.add_handler(MessageHandler(filters.Regex(r"^/bm\d+"), bm_command))


async def process_webhook_update(update_data: dict) -> None:
    token = os.getenv("tokenbot")
    if not token:
        raise RuntimeError("La variable de entorno tokenbot no está definida")
    application = ApplicationBuilder().token(token).updater(None).build()
    register_handlers(application)
    async with application:
        update = Update.de_json(update_data, application.bot)
        if update is not None:
            await application.process_update(update)


def main() -> None:
    token = os.getenv("tokenbot")
    if not token:
        raise RuntimeError("La variable de entorno tokenbot no está definida")
    get_admin_id()
    if not pg_dsn():
        ensure_author_index_sqlite()
    application = ApplicationBuilder().token(token).build()
    register_handlers(application)
    LOG.info("bot iniciado en modo polling version=%s", BOT_VERSION)
    application.run_polling()


if __name__ == "__main__":
    main()
