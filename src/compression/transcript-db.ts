/**
 * 独立低内存 SQLite FTS5 历史对话搜索库（Termux / 全平台通用）。
 *
 * 输入：会话 ID、T1 块与原文消息、搜索词或范围读取请求。
 * 输出：毫秒级中英文模糊检索（FTS5 trigram + 自动 LIKE 回退）与按块范围展开原文。
 * 预期：
 *   - 独立于宿主 `opencode.db` 存放，不膨胀宿主 KV 表；
 *   - 通过 `sqlite-adapter.ts` 使用内置 `bun:sqlite` / `node:sqlite`，零原生 C++ 依赖；
 *   - 常量低内存（cache_size=-4000 ≈ 4MB、mmap_size=0），支持多会话并发读写；
 *   - 删除会话时级联清理消息、索引与增量 vacuum，防止磁盘无限增长。
 */

import { existsSync, renameSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

import { isSessionDeleted } from "./deleted-sessions.ts"
import { openSqlite, type SqliteDatabase } from "./sqlite-adapter.ts"
import type { Block } from "./state.ts"
import type { MessageLike } from "./select.ts"
import { toStoredMessage, type StoredMessage, type StoredPart } from "./transcript-format.ts"

/** 单条检索命中结果。 */
export interface TranscriptSearchHit {
  readonly sessionID: string
  readonly blockID: string
  readonly msgIndex: number
  readonly msgID?: string
  readonly role: string
  readonly snippet: string
  readonly score: number
}

/** 独立搜索库接口。 */
export interface TranscriptSearchDb {
  readonly driver: "bun:sqlite" | "node:sqlite"
  readonly supportsFts5Trigram: boolean
  /** 写入/覆盖一个 T1 块的全部原文消息并同步更新 FTS5 索引。 */
  saveBlock(
    sessionID: string,
    block: Pick<Block, "id" | "fromId" | "toId">,
    messages: readonly (MessageLike | StoredMessage)[],
  ): void
  /** 检查指定块是否已入库。 */
  hasBlock(sessionID: string, blockID: string): boolean
  /** 读取指定块的全部或指定范围原文消息。 */
  loadBlockMessages(
    sessionID: string,
    blockID: string,
    options?: { readonly offset?: number; readonly limit?: number },
  ): readonly StoredMessage[]
  /** 统计指定块已入库的消息条数。 */
  countBlockMessages(sessionID: string, blockID: string): number
  /** 在指定会话内按关键词模糊检索（中英文均支持，默认从新到旧排序并支持翻页）。 */
  search(
    sessionID: string,
    query: string,
    options?: {
      readonly blockID?: string
      readonly limit?: number
      readonly offset?: number
      readonly sort?: "newest" | "relevance"
    },
  ): readonly TranscriptSearchHit[]
  /** 统计指定会话/块内命中关键词的消息总数（用于无损翻页）。 */
  countSearch(
    sessionID: string,
    query: string,
    options?: { readonly blockID?: string },
  ): number
  /** 删除整个会话的全部索引与原文并执行增量回收。 */
  deleteSession(sessionID: string): void
  /** 关闭数据库连接。 */
  close(): void
}

/** 输入：单条 StoredPart；输出：可供全文检索的纯文本片段。 */
function partPlainText(part: StoredPart): string {
  if (part.type === "text" && typeof part.text === "string") return part.text
  if (part.type === "tool-call") {
    const name = part.name ?? "tool"
    const input = part.input === undefined ? "" : safeJsonSnippet(part.input, 1500)
    return `[tool:${name}] ${input}`
  }
  if (part.type === "tool-result") {
    const name = part.name ?? "tool"
    const result = part.result === undefined ? "" : safeJsonSnippet(part.result, 2000)
    return `[result:${name}] ${result}`
  }
  if (part.type === "media") {
    return `[media:${part.filename ?? part.media?.source.mediaType ?? "attachment"}]`
  }
  return ""
}

function safeJsonSnippet(value: unknown, maxLen: number): string {
  try {
    const text = typeof value === "string" ? value : JSON.stringify(value)
    return text.length > maxLen ? text.slice(0, maxLen) : text
  } catch {
    return ""
  }
}

/** 输入：MessageLike 或 StoredMessage；输出：归一化后的 StoredMessage。 */
function normalizeStoredMessage(msg: MessageLike | StoredMessage): StoredMessage {
  const candidate = msg as { readonly content?: readonly unknown[] }
  if (
    Array.isArray(candidate.content) &&
    candidate.content.every(
      (part) =>
        typeof part === "object" &&
        part !== null &&
        ((part as { readonly type?: unknown }).type === "text" ||
          (part as { readonly type?: unknown }).type === "tool-call" ||
          (part as { readonly type?: unknown }).type === "tool-result" ||
          (part as { readonly type?: unknown }).type === "media"),
    )
  ) {
    // 若 media.source 已经是 StoredMediaSource，仍走一遍 toStoredMessage 以保证 bytes 转 base64 安全。
    return toStoredMessage(msg as MessageLike)
  }
  return toStoredMessage(msg as MessageLike)
}

/** 输入：StoredMessage；输出：用于 FTS5 建索引的纯文本。 */
export function extractMessagePlainText(message: StoredMessage): string {
  const parts: string[] = []
  for (const part of message.content) {
    const text = partPlainText(part).trim()
    if (text.length > 0) parts.push(text)
  }
  return parts.join("\n")
}

/** 输入：纯文本 + 关键词；输出：带命中上下文的紧凑片段（用于 LIKE 回退或短词查询）。 */
function buildSnippet(text: string, query: string, maxChars = 220): string {
  const clean = text.replace(/\s+/g, " ").trim()
  if (clean.length <= maxChars) return clean
  const lower = clean.toLowerCase()
  const needle = query.trim().toLowerCase()
  const idx = needle.length > 0 ? lower.indexOf(needle) : -1
  if (idx < 0) return `${clean.slice(0, maxChars)}…`
  const start = Math.max(0, idx - 60)
  const end = Math.min(clean.length, start + maxChars)
  const prefix = start > 0 ? "…" : ""
  const suffix = end < clean.length ? "…" : ""
  return `${prefix}${clean.slice(start, end)}${suffix}`
}

const MAX_QUERY_CODEPOINTS = 512

/** 清理查询词：移除 NUL 字节并截断超长输入，防止 SQLite C 字符串截断或慢查询。 */
function sanitizeQuery(raw: string): string {
  const cleaned = raw.replaceAll("\0", "").trim()
  if (cleaned.length === 0) return ""
  const chars = Array.from(cleaned)
  return chars.length > MAX_QUERY_CODEPOINTS ? chars.slice(0, MAX_QUERY_CODEPOINTS).join("") : cleaned
}

/** 输入：已清理的用户查询词；输出：安全的 FTS5 查询表达式（支持多词非连续命中并免疫所有操作符注入）。 */
function escapeFts5Query(clean: string): string {
  const tokens = clean.split(/\s+/).filter((token) => token.length > 0)
  if (tokens.length > 1 && tokens.every((token) => Array.from(token).length >= 3)) {
    return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" ")
  }
  return `"${clean.replaceAll('"', '""')}"`
}

/** 输入：用户输入查询词；输出：转义后的 LIKE 模糊匹配模式。 */
function escapeLikePattern(raw: string): string {
  return `%${raw.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`
}

function sqliteErrorText(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    return `${typeof code === "string" ? code : ""} ${error.message}`.toUpperCase()
  }
  return String(error).toUpperCase()
}

function isCorruptSqliteError(error: unknown): boolean {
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

function isFatalSqliteError(error: unknown): boolean {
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

function withBusyRetry<T>(work: () => T): T {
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

function quarantineCorruptDb(dbPath: string): void {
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

function clampFiniteInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const base = value !== undefined && Number.isFinite(value) ? Math.floor(value) : fallback
  return Math.min(max, Math.max(min, base))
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

/**
 * 输入：数据库路径（支持 `:memory:` 或磁盘路径）。
 * 输出：已初始化表结构与 FTS5 索引的 `TranscriptSearchDb`。
 */
async function openInitializedSqlite(dbPath: string): Promise<SqliteDatabase> {
  const db = await openSqlite(dbPath)
  try {
    initSchema(db)
    return db
  } catch (error) {
    try {
      db.close()
    } catch {
      // ignore
    }
    throw error
  }
}

export async function openTranscriptSearchDb(dbPath: string): Promise<TranscriptSearchDb> {
  let db: SqliteDatabase
  try {
    db = await openInitializedSqlite(dbPath)
  } catch (error) {
    if (dbPath !== ":memory:" && isCorruptSqliteError(error)) {
      quarantineCorruptDb(dbPath)
      db = await openInitializedSqlite(dbPath)
    } else {
      throw error
    }
  }

  let statements: ReturnType<typeof prepareStatements>
  try {
    statements = prepareStatements(db)
  } catch (error) {
    try {
      db.close()
    } catch {
      // ignore
    }
    throw error
  }
  const {
    upsertBlock,
    deleteBlockMessages,
    insertMessage,
    selectHasBlock,
    selectBlockCount,
    selectMessagesAll,
    selectMessagesSlice,
    deleteSessionMsgs,
    deleteSessionBlocks,
    searchFtsSessionNewest,
    searchFtsBlockNewest,
    searchFtsSessionRel,
    searchFtsBlockRel,
    countFtsSession,
    countFtsBlock,
    searchLikeSession,
    searchLikeBlock,
    countLikeSession,
    countLikeBlock,
  } = statements
  const onFatalError = (error: unknown): void => {
    if (isFatalSqliteError(error)) {
      void resetSharedTranscriptDbIfMatches(dbPath)
    }
  }

  return buildTranscriptDbFacade(db, dbPath, {
    upsertBlock,
    deleteBlockMessages,
    insertMessage,
    selectHasBlock,
    selectBlockCount,
    selectMessagesAll,
    selectMessagesSlice,
    deleteSessionMsgs,
    deleteSessionBlocks,
    searchFtsSessionNewest,
    searchFtsBlockNewest,
    searchFtsSessionRel,
    searchFtsBlockRel,
    countFtsSession,
    countFtsBlock,
    searchLikeSession,
    searchLikeBlock,
    countLikeSession,
    countLikeBlock,
  }, onFatalError)
}

function prepareStatements(db: SqliteDatabase) {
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

  const searchFtsSessionNewest = db.supportsFts5Trigram
    ? db.prepare(`
        SELECT m.session_id, m.block_id, m.msg_index, m.msg_id, m.role,
               snippet(transcript_fts, 0, '[', ']', '…', 24) AS snippet,
               bm25(transcript_fts) AS score
        FROM transcript_fts
        JOIN transcript_messages m ON m.id = transcript_fts.rowid
        WHERE transcript_fts MATCH ? AND m.session_id = ?
        ORDER BY m.id DESC
        LIMIT ? OFFSET ?
      `)
    : undefined

  const searchFtsBlockNewest = db.supportsFts5Trigram
    ? db.prepare(`
        SELECT m.session_id, m.block_id, m.msg_index, m.msg_id, m.role,
               snippet(transcript_fts, 0, '[', ']', '…', 24) AS snippet,
               bm25(transcript_fts) AS score
        FROM transcript_fts
        JOIN transcript_messages m ON m.id = transcript_fts.rowid
        WHERE transcript_fts MATCH ? AND m.session_id = ? AND m.block_id = ?
        ORDER BY m.id DESC
        LIMIT ? OFFSET ?
      `)
    : undefined

  const searchFtsSessionRel = db.supportsFts5Trigram
    ? db.prepare(`
        SELECT m.session_id, m.block_id, m.msg_index, m.msg_id, m.role,
               snippet(transcript_fts, 0, '[', ']', '…', 24) AS snippet,
               bm25(transcript_fts) AS score
        FROM transcript_fts
        JOIN transcript_messages m ON m.id = transcript_fts.rowid
        WHERE transcript_fts MATCH ? AND m.session_id = ?
        ORDER BY score ASC, m.id DESC
        LIMIT ? OFFSET ?
      `)
    : undefined

  const searchFtsBlockRel = db.supportsFts5Trigram
    ? db.prepare(`
        SELECT m.session_id, m.block_id, m.msg_index, m.msg_id, m.role,
               snippet(transcript_fts, 0, '[', ']', '…', 24) AS snippet,
               bm25(transcript_fts) AS score
        FROM transcript_fts
        JOIN transcript_messages m ON m.id = transcript_fts.rowid
        WHERE transcript_fts MATCH ? AND m.session_id = ? AND m.block_id = ?
        ORDER BY score ASC, m.id DESC
        LIMIT ? OFFSET ?
      `)
    : undefined

  const countFtsSession = db.supportsFts5Trigram
    ? db.prepare(`
        SELECT COUNT(*) AS cnt
        FROM transcript_fts
        JOIN transcript_messages m ON m.id = transcript_fts.rowid
        WHERE transcript_fts MATCH ? AND m.session_id = ?
      `)
    : undefined

  const countFtsBlock = db.supportsFts5Trigram
    ? db.prepare(`
        SELECT COUNT(*) AS cnt
        FROM transcript_fts
        JOIN transcript_messages m ON m.id = transcript_fts.rowid
        WHERE transcript_fts MATCH ? AND m.session_id = ? AND m.block_id = ?
      `)
    : undefined

  const searchLikeSession = db.prepare(`
    SELECT session_id, block_id, msg_index, msg_id, role, plain_text
    FROM transcript_messages
    WHERE session_id = ? AND plain_text LIKE ? ESCAPE '\\'
    ORDER BY id DESC
    LIMIT ? OFFSET ?
  `)
  const searchLikeBlock = db.prepare(`
    SELECT session_id, block_id, msg_index, msg_id, role, plain_text
    FROM transcript_messages
    WHERE session_id = ? AND block_id = ? AND plain_text LIKE ? ESCAPE '\\'
    ORDER BY id DESC
    LIMIT ? OFFSET ?
  `)
  const countLikeSession = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM transcript_messages
    WHERE session_id = ? AND plain_text LIKE ? ESCAPE '\\'
  `)
  const countLikeBlock = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM transcript_messages
    WHERE session_id = ? AND block_id = ? AND plain_text LIKE ? ESCAPE '\\'
  `)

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
    searchFtsSessionNewest,
    searchFtsBlockNewest,
    searchFtsSessionRel,
    searchFtsBlockRel,
    countFtsSession,
    countFtsBlock,
    searchLikeSession,
    searchLikeBlock,
    countLikeSession,
    countLikeBlock,
  }
}

function buildTranscriptDbFacade(
  db: SqliteDatabase,
  _dbPath: string,
  stmts: ReturnType<typeof prepareStatements>,
  onFatalError: (error: unknown) => void,
): TranscriptSearchDb {
  const {
    upsertBlock,
    deleteBlockMessages,
    insertMessage,
    selectHasBlock,
    selectBlockCount,
    selectMessagesAll,
    selectMessagesSlice,
    deleteSessionMsgs,
    deleteSessionBlocks,
    searchFtsSessionNewest,
    searchFtsBlockNewest,
    searchFtsSessionRel,
    searchFtsBlockRel,
    countFtsSession,
    countFtsBlock,
    searchLikeSession,
    searchLikeBlock,
    countLikeSession,
    countLikeBlock,
  } = stmts

  return {
    driver: db.driver,
    supportsFts5Trigram: db.supportsFts5Trigram,
    saveBlock(sessionID, block, messages) {
      if (isSessionDeleted(sessionID)) return
      try {
        withBusyRetry(() => {
          db.exec("BEGIN IMMEDIATE")
          try {
            upsertBlock.run(sessionID, block.id, block.fromId, block.toId, messages.length, Date.now())
            deleteBlockMessages.run(sessionID, block.id)
            for (let index = 0; index < messages.length; index += 1) {
              const msg = messages[index]
              if (msg === undefined) continue
              const stored = normalizeStoredMessage(msg)
              const plain = extractMessagePlainText(stored)
              insertMessage.run(
                sessionID,
                block.id,
                index,
                stored.id ?? null,
                stored.role,
                JSON.stringify(stored),
                plain,
              )
            }
            db.exec("COMMIT")
          } catch (error) {
            try {
              db.exec("ROLLBACK")
            } catch {
              // ignore
            }
            throw error
          }
        })
      } catch (error) {
        onFatalError(error)
        throw error
      }
    },
    hasBlock(sessionID, blockID) {
      try {
        return selectHasBlock.get(sessionID, blockID) !== undefined
      } catch (error) {
        onFatalError(error)
        throw error
      }
    },
    countBlockMessages(sessionID, blockID) {
      try {
        const row = selectBlockCount.get(sessionID, blockID)
        const cnt = row?.["cnt"]
        return typeof cnt === "number" ? cnt : 0
      } catch (error) {
        onFatalError(error)
        throw error
      }
    },
    loadBlockMessages(sessionID, blockID, options) {
      let rows: Record<string, unknown>[]
      try {
        rows =
          options?.limit !== undefined
            ? selectMessagesSlice.all(
                sessionID,
                blockID,
                clampFiniteInt(options.limit, 30, 1, 1000),
                clampFiniteInt(options.offset, 0, 0, Number.MAX_SAFE_INTEGER),
              )
            : selectMessagesAll.all(sessionID, blockID)
      } catch (error) {
        onFatalError(error)
        throw error
      }
      const out: StoredMessage[] = []
      for (const row of rows) {
        const rawJson = row["content_json"]
        if (typeof rawJson !== "string") continue
        try {
          const parsed = JSON.parse(rawJson) as unknown
          if (
            typeof parsed === "object" &&
            parsed !== null &&
            typeof (parsed as { role?: unknown }).role === "string" &&
            Array.isArray((parsed as { content?: unknown }).content)
          ) {
            out.push(parsed as StoredMessage)
          }
        } catch {
          // 跳过损坏的单条 JSON，不拖垮整块展开
        }
      }
      return out
    },
    search(sessionID, query, options) {
      const trimmed = sanitizeQuery(query)
      if (trimmed.length === 0) return []
      const limit = clampFiniteInt(options?.limit, 12, 1, 50)
      const offset = clampFiniteInt(options?.offset, 0, 0, Number.MAX_SAFE_INTEGER)
      const sort = options?.sort === "relevance" ? "relevance" : "newest"
      const blockID = options?.blockID?.trim()

      // FTS5 trigram 需要至少 3 个字符；短于 3 个字符（如 "缓存"、"AI"）自动走 LIKE 精确子串匹配！
      const ftsSessionStmt = sort === "relevance" ? searchFtsSessionRel : searchFtsSessionNewest
      const ftsBlockStmt = sort === "relevance" ? searchFtsBlockRel : searchFtsBlockNewest
      const canUseTrigram =
        db.supportsFts5Trigram &&
        ftsSessionStmt !== undefined &&
        ftsBlockStmt !== undefined &&
        Array.from(trimmed).length >= 3

      if (canUseTrigram) {
        try {
          const matchExpr = escapeFts5Query(trimmed)
          const rows = (
            blockID !== undefined && blockID.length > 0
              ? ftsBlockStmt.all(matchExpr, sessionID, blockID, limit, offset)
              : ftsSessionStmt.all(matchExpr, sessionID, limit, offset)
          ) as unknown as readonly {
            readonly session_id: string
            readonly block_id: string
            readonly msg_index: number
            readonly msg_id: string | null
            readonly role: string
            readonly snippet: string
            readonly score: number
          }[]
          return rows.map((row) => ({
            sessionID: row.session_id,
            blockID: row.block_id,
            msgIndex: row.msg_index,
            ...(typeof row.msg_id === "string" && row.msg_id.length > 0 ? { msgID: row.msg_id } : {}),
            role: row.role,
            snippet: typeof row.snippet === "string" ? row.snippet : "",
            score: typeof row.score === "number" ? row.score : 0,
          }))
        } catch (error) {
          onFatalError(error)
          // FTS 查询偶发失败时自动回退 LIKE
        }
      }

      try {
        const pattern = escapeLikePattern(trimmed)
        const rows = (
          blockID !== undefined && blockID.length > 0
            ? searchLikeBlock.all(sessionID, blockID, pattern, limit, offset)
            : searchLikeSession.all(sessionID, pattern, limit, offset)
        ) as unknown as readonly {
          readonly session_id: string
          readonly block_id: string
          readonly msg_index: number
          readonly msg_id: string | null
          readonly role: string
          readonly plain_text: string
        }[]
        return rows.map((row) => ({
          sessionID: row.session_id,
          blockID: row.block_id,
          msgIndex: row.msg_index,
          ...(typeof row.msg_id === "string" && row.msg_id.length > 0 ? { msgID: row.msg_id } : {}),
          role: row.role,
          snippet: buildSnippet(row.plain_text, trimmed),
          score: 0,
        }))
      } catch (error) {
        onFatalError(error)
        return []
      }
    },
    countSearch(sessionID, query, options) {
      const trimmed = sanitizeQuery(query)
      if (trimmed.length === 0) return 0
      const blockID = options?.blockID?.trim()
      const canUseTrigram =
        db.supportsFts5Trigram &&
        countFtsSession !== undefined &&
        countFtsBlock !== undefined &&
        Array.from(trimmed).length >= 3
      if (canUseTrigram) {
        try {
          const matchExpr = escapeFts5Query(trimmed)
          const row =
            blockID !== undefined && blockID.length > 0
              ? countFtsBlock.get(matchExpr, sessionID, blockID)
              : countFtsSession.get(matchExpr, sessionID)
          const cnt = row?.["cnt"]
          return typeof cnt === "number" ? cnt : 0
        } catch (error) {
          onFatalError(error)
        }
      }
      try {
        const pattern = escapeLikePattern(trimmed)
        const row =
          blockID !== undefined && blockID.length > 0
            ? countLikeBlock.get(sessionID, blockID, pattern)
            : countLikeSession.get(sessionID, pattern)
        const cnt = row?.["cnt"]
        return typeof cnt === "number" ? cnt : 0
      } catch (error) {
        onFatalError(error)
        return 0
      }
    },
    deleteSession(sessionID) {
      try {
        withBusyRetry(() => {
          db.exec("BEGIN IMMEDIATE")
          try {
            deleteSessionMsgs.run(sessionID)
            deleteSessionBlocks.run(sessionID)
            db.exec("COMMIT")
          } catch (error) {
            try {
              db.exec("ROLLBACK")
            } catch {
              // ignore
            }
            throw error
          }
        })
      } catch (error) {
        onFatalError(error)
        throw error
      }
      try {
        db.exec("PRAGMA incremental_vacuum(64);")
      } catch {
        // best effort
      }
    },
    close() {
      db.close()
    },
  }
}

/** 默认搜索库文件路径：独立于 opencode.db，Termux 与桌面平台通用。 */
export function defaultSearchDbPath(): string {
  const env = process.env["OPENCODE_COMPRESSED_CONTEXT_DB"]?.trim()
  if (env !== undefined && env.length > 0) return env
  const xdg = process.env["XDG_DATA_HOME"]?.trim()
  if (xdg !== undefined && xdg.length > 0) {
    return join(xdg, "opencode", "compressed-context", "search-index.sqlite")
  }
  try {
    const home = homedir().trim()
    if (home.length > 0 && home !== "/") {
      return join(home, ".local", "share", "opencode", "compressed-context", "search-index.sqlite")
    }
  } catch {
    // Termux/容器无 HOME 时自动退回临时目录
  }
  return join(tmpdir(), "opencode", "compressed-context", "search-index.sqlite")
}

async function resetSharedTranscriptDbIfMatches(dbPath: string): Promise<void> {
  if (sharedDbPath !== dbPath) return
  await closeSharedTranscriptDb()
}

let sharedDbPromise: Promise<TranscriptSearchDb> | undefined
let sharedDbPath: string | undefined

/** 获取进程级共享的独立搜索库单例；路径变更时自动重开。 */
export function getSharedTranscriptDb(dbPath = defaultSearchDbPath()): Promise<TranscriptSearchDb> {
  if (sharedDbPromise !== undefined && sharedDbPath === dbPath) {
    return sharedDbPromise
  }
  sharedDbPath = dbPath
  sharedDbPromise = openTranscriptSearchDb(dbPath).catch((error: unknown) => {
    sharedDbPromise = undefined
    sharedDbPath = undefined
    throw error
  })
  return sharedDbPromise
}

/** 关闭共享搜索库连接（插件卸载或测试清理时调用）。 */
export async function closeSharedTranscriptDb(): Promise<void> {
  const current = sharedDbPromise
  sharedDbPromise = undefined
  sharedDbPath = undefined
  if (current === undefined) return
  try {
    const db = await current
    db.close()
  } catch {
    // ignore
  }
}
