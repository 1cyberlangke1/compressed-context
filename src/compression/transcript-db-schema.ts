/**
 * `transcript-db` SQLite 表结构初始化、老库升级、错误分类、忙重试、损坏隔离与预编译语句。
 */

import { existsSync, renameSync } from "node:fs"

import { openSqlite, type SqliteDatabase } from "./sqlite-adapter.ts"

function sqliteErrorText(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    return `${typeof code === "string" ? code : ""} ${error.message}`.toUpperCase()
  }
  return String(error).toUpperCase()
}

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

function hasColumn(db: SqliteDatabase, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all()
  return rows.some((row) => row["name"] === column)
}

function hasTable(db: SqliteDatabase, table: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(table)
  return row !== undefined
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
      search_tokens TEXT NOT NULL DEFAULT '',
      UNIQUE (session_id, block_id, msg_index)
    );

    CREATE INDEX IF NOT EXISTS idx_tm_session_block
      ON transcript_messages (session_id, block_id, msg_index);

    CREATE INDEX IF NOT EXISTS idx_tm_session_id
      ON transcript_messages (session_id, id DESC);

    CREATE TABLE IF NOT EXISTS transcript_vectors (
      msg_id INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      vec_1bit BLOB NOT NULL,
      vec_int8 BLOB NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_tv_session_model
      ON transcript_vectors (session_id, model_id);

    CREATE TRIGGER IF NOT EXISTS transcript_messages_vec_ad AFTER DELETE ON transcript_messages BEGIN
      DELETE FROM transcript_vectors WHERE msg_id = old.id;
    END;
  `)

  // 兼容旧版库：自动补齐 search_tokens 列，并检测是否首次创建分词 FTS5 虚表
  const addedSearchTokensCol = !hasColumn(db, "transcript_messages", "search_tokens")
  if (addedSearchTokensCol) {
    db.exec("ALTER TABLE transcript_messages ADD COLUMN search_tokens TEXT NOT NULL DEFAULT '';")
  }
  const hadTrigramFts = hasTable(db, "transcript_fts")
  const hadTokenFts = hasTable(db, "transcript_tokens_fts")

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

      DROP TRIGGER IF EXISTS transcript_messages_au;
      CREATE TRIGGER transcript_messages_au AFTER UPDATE OF plain_text ON transcript_messages BEGIN
        INSERT INTO transcript_fts(transcript_fts, rowid, plain_text) VALUES ('delete', old.id, old.plain_text);
        INSERT INTO transcript_fts(rowid, plain_text) VALUES (new.id, new.plain_text);
      END;

      CREATE VIRTUAL TABLE IF NOT EXISTS transcript_tokens_fts USING fts5(
        search_tokens,
        content='transcript_messages',
        content_rowid='id',
        tokenize='unicode61 remove_diacritics 0'
      );

      CREATE TRIGGER IF NOT EXISTS transcript_messages_tok_ai AFTER INSERT ON transcript_messages BEGIN
        INSERT INTO transcript_tokens_fts(rowid, search_tokens) VALUES (new.id, new.search_tokens);
      END;

      CREATE TRIGGER IF NOT EXISTS transcript_messages_tok_ad AFTER DELETE ON transcript_messages BEGIN
        INSERT INTO transcript_tokens_fts(transcript_tokens_fts, rowid, search_tokens)
        VALUES ('delete', old.id, old.search_tokens);
      END;

      CREATE TRIGGER IF NOT EXISTS transcript_messages_tok_au AFTER UPDATE OF search_tokens ON transcript_messages BEGIN
        INSERT INTO transcript_tokens_fts(transcript_tokens_fts, rowid, search_tokens)
        VALUES ('delete', old.id, old.search_tokens);
        INSERT INTO transcript_tokens_fts(rowid, search_tokens) VALUES (new.id, new.search_tokens);
      END;
    `)
    // 旧库已有历史行时必须先 rebuild external-content FTS5，否则后续 UPDATE/DELETE 触发器会报 malformed。
    if (!hadTrigramFts || addedSearchTokensCol || !hadTokenFts) {
      const hasExistingRows = db.prepare("SELECT 1 AS ok FROM transcript_messages LIMIT 1").get() !== undefined
      if (hasExistingRows) {
        if (!hadTrigramFts) {
          db.exec("INSERT INTO transcript_fts(transcript_fts) VALUES('rebuild');")
        }
        if (addedSearchTokensCol || !hadTokenFts) {
          db.exec("INSERT INTO transcript_tokens_fts(transcript_tokens_fts) VALUES('rebuild');")
        }
      }
    }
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
    INSERT INTO transcript_messages (session_id, block_id, msg_index, msg_id, role, content_json, plain_text, search_tokens)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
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

  // 老库 search_tokens 回填
  const countMissingTokens = db.prepare(
    "SELECT COUNT(*) AS cnt FROM transcript_messages WHERE search_tokens = '' AND plain_text != ''",
  )
  const listMissingTokens = db.prepare(
    "SELECT id, plain_text FROM transcript_messages WHERE search_tokens = '' AND plain_text != '' ORDER BY id ASC LIMIT ?",
  )
  const updateMessageTokens = db.prepare(
    "UPDATE transcript_messages SET search_tokens = ? WHERE id = ?",
  )

  // 向量存取与增量补建（仅当目标消息仍存在时才写入，防止会话在回填期间被删后产生孤儿向量）
  const upsertVector = db.prepare(`
    INSERT INTO transcript_vectors (msg_id, session_id, model_id, vec_1bit, vec_int8)
    SELECT ?, ?, ?, ?, ?
    WHERE EXISTS (SELECT 1 FROM transcript_messages WHERE id = ?)
    ON CONFLICT(msg_id) DO UPDATE SET
      session_id = excluded.session_id,
      model_id = excluded.model_id,
      vec_1bit = excluded.vec_1bit,
      vec_int8 = excluded.vec_int8
  `)
  const countUnindexedVectors = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM transcript_messages m
    LEFT JOIN transcript_vectors v ON v.msg_id = m.id AND v.model_id = ?
    WHERE v.msg_id IS NULL AND m.plain_text != ''
  `)
  const listUnindexedVectors = db.prepare(`
    SELECT m.id, m.session_id, m.plain_text
    FROM transcript_messages m
    LEFT JOIN transcript_vectors v ON v.msg_id = m.id AND v.model_id = ?
    WHERE v.msg_id IS NULL AND m.plain_text != '' AND (? IS NULL OR m.id < ?)
    ORDER BY m.id DESC
    LIMIT ?
  `)
  const listSessionVectors1Bit = db.prepare(`
    SELECT v.msg_id, v.vec_1bit
    FROM transcript_vectors v
    JOIN transcript_messages m ON m.id = v.msg_id
    WHERE v.session_id = ? AND v.model_id = ?
    ORDER BY v.msg_id DESC
  `)
  const listBlockVectors1Bit = db.prepare(`
    SELECT v.msg_id, v.vec_1bit
    FROM transcript_vectors v
    JOIN transcript_messages m ON m.id = v.msg_id
    WHERE v.session_id = ? AND m.block_id = ? AND v.model_id = ?
    ORDER BY v.msg_id DESC
  `)

  // 先用 MATERIALIZED CTE 截取目标页 rowid，仅对最终返回的 LIMIT 条记录计算 snippet()（避免全命中集高亮）。
  const prepareIfTrigram = (sql: () => string) => (db.supportsFts5Trigram ? db.prepare(sql()) : undefined)

  const prepareFtsSearch = (byBlock: boolean, byRelevance: boolean) =>
    prepareIfTrigram(() => {
      const blockFilter = byBlock ? " AND m.block_id = ?" : ""
      const cteScore = byRelevance ? ", bm25(transcript_fts) AS score" : ""
      const order = byRelevance ? "score ASC, m.id DESC" : "m.id DESC"
      const outScore = byRelevance ? "top.score" : "bm25(transcript_fts)"
      return `
        WITH top AS MATERIALIZED (
          SELECT m.id AS rid${cteScore}
          FROM transcript_fts
          JOIN transcript_messages m ON m.id = transcript_fts.rowid
          WHERE transcript_fts MATCH ? AND m.session_id = ?${blockFilter}
          ORDER BY ${order}
          LIMIT ? OFFSET ?
        )
        SELECT m.id, m.session_id, m.block_id, m.msg_index, m.msg_id, m.role,
               snippet(transcript_fts, 0, '[', ']', '…', 24) AS snippet,
               ${outScore} AS score
        FROM top
        JOIN transcript_messages m ON m.id = top.rid
        JOIN transcript_fts ON transcript_fts.rowid = top.rid
        WHERE transcript_fts MATCH ?
        ORDER BY ${order}
      `
    })

  // 分词 FTS5（支持 2 字中文与 camelCase/snake_case 代码子词 BM25）
  const prepareTokensSearch = (byBlock: boolean, byRelevance: boolean) =>
    prepareIfTrigram(() => {
      const blockFilter = byBlock ? " AND m.block_id = ?" : ""
      const orderClause = byRelevance ? "ORDER BY score ASC, m.id DESC" : "ORDER BY m.id DESC"
      return `
        SELECT m.id, m.session_id, m.block_id, m.msg_index, m.msg_id, m.role, m.plain_text, m.search_tokens,
               bm25(transcript_tokens_fts) AS score
        FROM transcript_tokens_fts
        JOIN transcript_messages m ON m.id = transcript_tokens_fts.rowid
        WHERE transcript_tokens_fts MATCH ? AND m.session_id = ?${blockFilter}
        ${orderClause}
        LIMIT ? OFFSET ?
      `
    })

  const prepareMatchCount = (table: "transcript_fts" | "transcript_tokens_fts", byBlock: boolean) =>
    prepareIfTrigram(() => `
      SELECT COUNT(*) AS cnt
      FROM ${table}
      JOIN transcript_messages m ON m.id = ${table}.rowid
      WHERE ${table} MATCH ? AND m.session_id = ?${byBlock ? " AND m.block_id = ?" : ""}
    `)

  const prepareFtsCount = (byBlock: boolean) => prepareMatchCount("transcript_fts", byBlock)
  const prepareTokensCount = (byBlock: boolean) => prepareMatchCount("transcript_tokens_fts", byBlock)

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
    countMissingTokens,
    listMissingTokens,
    updateMessageTokens,
    upsertVector,
    countUnindexedVectors,
    listUnindexedVectors,
    listSessionVectors1Bit,
    listBlockVectors1Bit,
    searchFtsSessionNewest: prepareFtsSearch(false, false),
    searchFtsBlockNewest: prepareFtsSearch(true, false),
    searchFtsSessionRel: prepareFtsSearch(false, true),
    searchFtsBlockRel: prepareFtsSearch(true, true),
    countFtsSession: prepareFtsCount(false),
    countFtsBlock: prepareFtsCount(true),
    searchTokensSessionNewest: prepareTokensSearch(false, false),
    searchTokensBlockNewest: prepareTokensSearch(true, false),
    searchTokensSessionRel: prepareTokensSearch(false, true),
    searchTokensBlockRel: prepareTokensSearch(true, true),
    countTokensSession: prepareTokensCount(false),
    countTokensBlock: prepareTokensCount(true),
  }
}
