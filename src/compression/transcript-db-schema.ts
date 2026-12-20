/**
 * `transcript-db` SQLite 表结构初始化、错误分类、忙重试、损坏隔离与预编译语句。
 */

import { existsSync, renameSync } from "node:fs"

import { sqliteErrorText } from "../shared/error-text.ts"
import { openSqlite, type SqliteDatabase } from "./sqlite-adapter.ts"

export function isCorruptSqliteError(error: unknown): boolean {
  const text = sqliteErrorText(error)
  return (
    text.includes("SQLITE_CORRUPT") ||
    text.includes("SQLITE_NOTADB") ||
    text.includes("NOT A DATABASE") ||
    text.includes("DATABASE DISK IMAGE IS MALFORMED")
  )
}

function isBusySqliteError(error: unknown): boolean {
  const text = sqliteErrorText(error)
  return (
    text.includes("SQLITE_BUSY") ||
    text.includes("SQLITE_LOCKED") ||
    text.includes("DATABASE IS LOCKED") ||
    text.includes("DATABASE TABLE IS LOCKED")
  )
}

export function isFatalSqliteError(error: unknown): boolean {
  const text = sqliteErrorText(error)
  return (
    isCorruptSqliteError(error) ||
    text.includes("SQLITE_IOERR") ||
    text.includes("SQLITE_READONLY_DBMOVED") ||
    text.includes("CLOSED")
  )
}

function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // fallback: skip sleep if SharedArrayBuffer unavailable
  }
}

export function withBusyRetry<T>(work: () => T): T {
  const delays = [30, 80, 200]
  for (let attempt = 0; ; attempt += 1) {
    try {
      return work()
    } catch (error) {
      const delay = delays[attempt]
      if (delay === undefined || !isBusySqliteError(error)) throw error
      sleepSyncMs(delay)
    }
  }
}

export function quarantineCorruptDb(dbPath: string): void {
  const stamp = Date.now().toString()
  for (const suffix of ["", "-wal", "-shm"]) {
    const target = `${dbPath}${suffix}`
    try {
      if (existsSync(target)) {
        renameSync(target, `${target}.corrupt-${stamp}`)
      }
    } catch {
      // best effort
    }
  }
}

function initSchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS transcript_blocks (
      session_id TEXT NOT NULL,
      block_id TEXT NOT NULL,
      from_id TEXT NOT NULL,
      to_id TEXT NOT NULL,
      msg_count INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, block_id)
    );

    CREATE TABLE IF NOT EXISTS transcript_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      block_id TEXT NOT NULL,
      msg_index INTEGER NOT NULL,
      msg_id TEXT,
      role TEXT NOT NULL,
      content_json TEXT NOT NULL,
      plain_text TEXT NOT NULL,
      UNIQUE (session_id, block_id, msg_index)
    );

    CREATE INDEX IF NOT EXISTS idx_tm_session_block
      ON transcript_messages (session_id, block_id, msg_index);

    CREATE INDEX IF NOT EXISTS idx_tm_session_id
      ON transcript_messages (session_id, id DESC);
  `)

  if (db.supportsFts5Trigram) {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS transcript_fts USING fts5(
        plain_text,
        content='transcript_messages',
        content_rowid='id',
        tokenize='trigram'
      );

      CREATE TRIGGER IF NOT EXISTS transcript_messages_ai AFTER INSERT ON transcript_messages BEGIN
        INSERT INTO transcript_fts(rowid, plain_text) VALUES (new.id, new.plain_text);
      END;

      CREATE TRIGGER IF NOT EXISTS transcript_messages_ad AFTER DELETE ON transcript_messages BEGIN
        INSERT INTO transcript_fts(transcript_fts, rowid, plain_text) VALUES ('delete', old.id, old.plain_text);
      END;

      CREATE TRIGGER IF NOT EXISTS transcript_messages_au AFTER UPDATE ON transcript_messages BEGIN
        INSERT INTO transcript_fts(transcript_fts, rowid, plain_text) VALUES ('delete', old.id, old.plain_text);
        INSERT INTO transcript_fts(rowid, plain_text) VALUES (new.id, new.plain_text);
      END;
    `)
  }
}

export function closeQuietly(db: SqliteDatabase): void {
  try {
    db.close()
  } catch {
    // ignore
  }
}

export async function openInitializedSqlite(dbPath: string): Promise<SqliteDatabase> {
  const db = await openSqlite(dbPath)
  try {
    initSchema(db)
    return db
  } catch (error) {
    closeQuietly(db)
    throw error
  }
}

export function prepareStatements(db: SqliteDatabase) {
  const upsertBlock = db.prepare(`
    INSERT INTO transcript_blocks (session_id, block_id, from_id, to_id, msg_count, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, block_id) DO UPDATE SET
      from_id = excluded.from_id,
      to_id = excluded.to_id,
      msg_count = excluded.msg_count,
      created_at = excluded.created_at
  `)
  const deleteBlockMessages = db.prepare(
    "DELETE FROM transcript_messages WHERE session_id = ? AND block_id = ?",
  )
  const insertMessage = db.prepare(`
    INSERT INTO transcript_messages (session_id, block_id, msg_index, msg_id, role, content_json, plain_text)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  const selectHasBlock = db.prepare(
    "SELECT 1 AS ok FROM transcript_blocks WHERE session_id = ? AND block_id = ? LIMIT 1",
  )
  const selectBlockCount = db.prepare(
    "SELECT COUNT(*) AS cnt FROM transcript_messages WHERE session_id = ? AND block_id = ?",
  )
  const selectMessagesAll = db.prepare(
    "SELECT content_json FROM transcript_messages WHERE session_id = ? AND block_id = ? ORDER BY msg_index ASC",
  )
  const selectMessagesSlice = db.prepare(
    "SELECT content_json FROM transcript_messages WHERE session_id = ? AND block_id = ? ORDER BY msg_index ASC LIMIT ? OFFSET ?",
  )
  const deleteSessionMsgs = db.prepare("DELETE FROM transcript_messages WHERE session_id = ?")
  const deleteSessionBlocks = db.prepare("DELETE FROM transcript_blocks WHERE session_id = ?")

  // 先用 MATERIALIZED CTE 截取目标页 rowid，仅对最终返回的 LIMIT 条记录计算 snippet()（避免全命中集高亮）。
  const prepareFtsSearch = (byBlock: boolean, byRelevance: boolean) => {
    if (!db.supportsFts5Trigram) return undefined
    const blockFilter = byBlock ? " AND m.block_id = ?" : ""
    if (byRelevance) {
      return db.prepare(`
        WITH top AS MATERIALIZED (
          SELECT m.id AS rid, bm25(transcript_fts) AS score
          FROM transcript_fts
          JOIN transcript_messages m ON m.id = transcript_fts.rowid
          WHERE transcript_fts MATCH ? AND m.session_id = ?${blockFilter}
          ORDER BY score ASC, m.id DESC
          LIMIT ? OFFSET ?
        )
        SELECT m.session_id, m.block_id, m.msg_index, m.msg_id, m.role,
               snippet(transcript_fts, 0, '[', ']', '…', 24) AS snippet,
               top.score AS score
        FROM top
        JOIN transcript_messages m ON m.id = top.rid
        JOIN transcript_fts ON transcript_fts.rowid = top.rid
        WHERE transcript_fts MATCH ?
        ORDER BY top.score ASC, m.id DESC
      `)
    }
    return db.prepare(`
      WITH top AS MATERIALIZED (
        SELECT m.id AS rid
        FROM transcript_fts
        JOIN transcript_messages m ON m.id = transcript_fts.rowid
        WHERE transcript_fts MATCH ? AND m.session_id = ?${blockFilter}
        ORDER BY m.id DESC
        LIMIT ? OFFSET ?
      )
      SELECT m.session_id, m.block_id, m.msg_index, m.msg_id, m.role,
             snippet(transcript_fts, 0, '[', ']', '…', 24) AS snippet,
             bm25(transcript_fts) AS score
      FROM top
      JOIN transcript_messages m ON m.id = top.rid
      JOIN transcript_fts ON transcript_fts.rowid = top.rid
      WHERE transcript_fts MATCH ?
      ORDER BY m.id DESC
    `)
  }

  const prepareFtsCount = (byBlock: boolean) => {
    if (!db.supportsFts5Trigram) return undefined
    const blockFilter = byBlock ? " AND m.block_id = ?" : ""
    return db.prepare(`
      SELECT COUNT(*) AS cnt
      FROM transcript_fts
      JOIN transcript_messages m ON m.id = transcript_fts.rowid
      WHERE transcript_fts MATCH ? AND m.session_id = ?${blockFilter}
    `)
  }

  return {
    upsertBlock,
    deleteBlockMessages,
    insertMessage,
    selectHasBlock,
    selectBlockCount,
    selectMessagesAll,
    selectMessagesSlice,
    deleteSessionMsgs,
    deleteSessionBlocks,
    searchFtsSessionNewest: prepareFtsSearch(false, false),
    searchFtsBlockNewest: prepareFtsSearch(true, false),
    searchFtsSessionRel: prepareFtsSearch(false, true),
    searchFtsBlockRel: prepareFtsSearch(true, true),
    countFtsSession: prepareFtsCount(false),
    countFtsBlock: prepareFtsCount(true),
  }
}
