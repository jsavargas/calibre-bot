-- Esquema Postgres que usa calibre-bot (compatible con Neon, Supabase o Vercel Postgres).
-- Lo poblará el proyecto de subida (upload); el bot solo lee estas tablas.

CREATE TABLE IF NOT EXISTS books (
    calibre_id BIGINT PRIMARY KEY,
    uuid TEXT,
    titulo TEXT NOT NULL,
    autor TEXT,
    serie TEXT,
    fecha TEXT NOT NULL,
    chat_id BIGINT,
    message_id BIGINT,
    cover_message_id BIGINT,
    calibre_last_modified TEXT,
    estado TEXT NOT NULL DEFAULT 'ok',
    error TEXT
);
CREATE INDEX IF NOT EXISTS idx_books_fecha ON books(fecha DESC);

CREATE TABLE IF NOT EXISTS autores (
    id BIGINT PRIMARY KEY,
    nombre TEXT NOT NULL,
    normalizado TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_autores_normalizado ON autores(normalizado);

CREATE TABLE IF NOT EXISTS libros_autores (
    calibre_id BIGINT NOT NULL,
    autor_id BIGINT NOT NULL,
    PRIMARY KEY (calibre_id, autor_id)
);
CREATE INDEX IF NOT EXISTS idx_libros_autores_autor ON libros_autores(autor_id);
