import logging
import os
import re
import sqlite3
from functools import wraps

from telegram import Update
from telegram.error import TelegramError
from telegram.ext import ApplicationBuilder, CommandHandler, ContextTypes, MessageHandler, filters

from authors import author_books, ensure_author_index, list_authors
from logging_setup import setup_logging

LOG = logging.getLogger("bot")


BOT_VERSION = "0.0.0009"


def get_admin_id() -> int:
    value = os.getenv("admin")
    if not value:
        raise RuntimeError("La variable de entorno admin no está definida")
    try:
        return int(value)
    except ValueError as exc:
        raise RuntimeError("La variable de entorno admin debe ser numérica") from exc


ADMIN_ID = get_admin_id()
LOCAL_DB = os.getenv("LOCAL_DB", "./data/library.db")
CALIBRE_DB = os.getenv("CALIBRE_DB", "/calibre-web/metadata.db")
MAX_REPLY_CHARS = 3800

WELCOME_MESSAGE = (
    "¡Hola! Bienvenido al bot.\n"
    "Usa /id para obtener el chat ID y tu user ID.\n"
    "Usa /version para ver la versión.\n"
    "Usa /count para ver cuántos EPUBs se subieron.\n"
    "Usa /autor para elegir un autor y /ax<id> para ver sus libros.\n"
    "Usa /bm<id> para descargar la portada y el EPUB."
)


def count_epubs() -> int:
    con = sqlite3.connect(LOCAL_DB)
    try:
        return con.execute("SELECT COUNT(*) FROM books WHERE estado = 'ok'").fetchone()[0]
    finally:
        con.close()


def find_book_by_message_id(message_id: int):
    con = sqlite3.connect(LOCAL_DB)
    try:
        try:
            return con.execute(
                "SELECT chat_id, message_id, cover_message_id, titulo "
                "FROM books WHERE message_id = ? AND estado = 'ok'",
                (message_id,),
            ).fetchone()
        except sqlite3.OperationalError:
            row = con.execute(
                "SELECT chat_id, message_id, titulo "
                "FROM books WHERE message_id = ? AND estado = 'ok'",
                (message_id,),
            ).fetchone()
            return (row[0], row[1], None, row[2]) if row else None
    finally:
        con.close()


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
        if user is None or user.id != ADMIN_ID:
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
        total = count_epubs()
    except sqlite3.Error as exc:
        LOG.error("command=count error=%s", type(exc).__name__)
        await update.message.reply_text("No pude leer el contador.")
        return
    LOG.info("command=count chat_id=%s user_id=%s total=%s", update.effective_chat.id, update.effective_user.id, total)
    await update.message.reply_text(f"EPUBs subidos a Telegram: {total}")


@admin_only
async def autor_command(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    query = " ".join(context.args or []).strip()
    try:
        ensure_author_index(LOCAL_DB, CALIBRE_DB)
        authors = list_authors(LOCAL_DB, query or None)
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
    except sqlite3.Error as exc:
        LOG.error("command=autor error=%s", type(exc).__name__)
        await update.message.reply_text("No pude leer los autores.")


@admin_only
async def ax_command(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    match = re.match(r"^/ax(\d+)(?:@\w+)?(?:\s|$)", update.effective_message.text or "")
    if not match:
        return
    author_id = int(match.group(1))
    try:
        ensure_author_index(LOCAL_DB, CALIBRE_DB)
        name, books = author_books(LOCAL_DB, author_id)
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
    except sqlite3.Error as exc:
        LOG.error("command=ax error=%s", type(exc).__name__)
        await update.message.reply_text("No pude leer los libros del autor.")


@admin_only
async def bm_command(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    match = re.match(r"^/bm(\d+)(?:@\w+)?(?:\s|$)", update.effective_message.text or "")
    if not match:
        return
    message_id = int(match.group(1))
    try:
        book = find_book_by_message_id(message_id)
    except sqlite3.Error as exc:
        LOG.error("command=bm db_error=%s message_id=%s", type(exc).__name__, message_id)
        await update.message.reply_text("No pude leer el libro.")
        return
    if book is None:
        await update.message.reply_text("No encontré ese libro.")
        return

    group_chat_id, stored_id, cover_id, titulo = book
    target_chat_id = update.effective_chat.id
    cover_id = cover_id or (stored_id - 1 if stored_id > 1 else None)

    async def copy(message_id):
        copied = await context.bot.copy_messages(
            chat_id=target_chat_id,
            from_chat_id=group_chat_id,
            message_ids=[message_id],
        )
        if not copied:
            raise TelegramError(f"copy_messages vacío para {message_id}")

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
        LOG.error(
            "command=bm telegram_error=%s message_id=%s",
            type(exc).__name__,
            stored_id,
        )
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


def main() -> None:
    setup_logging("bot", os.getenv("LOG_DIR", "./data/logs"))
    token = os.getenv("tokenbot")
    if not token:
        raise RuntimeError("La variable de entorno tokenbot no está definida")

    ensure_author_index(LOCAL_DB, CALIBRE_DB)
    application = ApplicationBuilder().token(token).build()
    application.add_handler(CommandHandler("start", start_command))
    application.add_handler(CommandHandler("id", id_command))
    application.add_handler(CommandHandler("version", version_command))
    application.add_handler(CommandHandler("count", count_command))
    application.add_handler(CommandHandler("autor", autor_command))
    application.add_handler(MessageHandler(filters.Regex(r"^/ax\d+"), ax_command))
    application.add_handler(MessageHandler(filters.Regex(r"^/bm\d+"), bm_command))
    LOG.info("bot iniciado version=%s", BOT_VERSION)
    try:
        application.run_polling()
    except Exception:
        LOG.exception("bot detenido por error")
        raise
    LOG.info("bot detenido")


if __name__ == "__main__":
    main()
