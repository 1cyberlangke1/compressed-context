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

import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

import { getBounded, setBounded } from "../shared/bounded.ts"
import { isSessionDeleted } from "./deleted-sessions.ts"
import type { SqliteDatabase } from "./sqlite-adapter.ts"
import type { Block } from "./state.ts"
import type { MessageLike } from "./select.ts"
import {
  buildFts5Query,
  buildLikeClauses,
  buildSnippet,
  canUseFts5Trigram,
  clampFiniteInt,
  escapeLikePattern,
  extractMessagePlainText,
  parseSearchScope,
  toSearchHit,
  type TranscriptSearchHit,
} from "./transcript-db-query.ts"
import {
  closeQuietly,
  isCorruptSqliteError,
  isFatalSqliteError,
  openInitializedSqlite,
  prepareStatements,
  quarantineCorruptDb,
  withBusyRetry,
} from "./transcript-db-schema.ts"
import { toStoredMessage, type StoredMessage } from "./transcript-format.ts"

export { extractMessagePlainText, type TranscriptSearchHit }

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

/**
 * 输入：数据库路径（支持 `:memory:` 或磁盘路径）。
 * 输出：已初始化表结构与 FTS5 索引的 `TranscriptSearchDb`。
 */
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
    closeQuietly(db)
    throw error
  }
  const onFatalError = (error: unknown): void => {
    if (isFatalSqliteError(error)) {
      void resetSharedTranscriptDbIfMatches(dbPath)
    }
  }

  return buildTranscriptDbFacade(db, dbPath, statements, onFatalError)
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
  } = stmts

  const likeStmtCache = new Map<string, ReturnType<SqliteDatabase["prepare"]>>()
  const getLikeStmt = (sql: string): ReturnType<SqliteDatabase["prepare"]> => {
    const cached = getBounded(likeStmtCache, sql)
    if (cached !== undefined) return cached
    const prepared = db.prepare(sql)
    setBounded(likeStmtCache, sql, prepared, 64)
    return prepared
  }

  const runImmediateTx = (work: () => void): void => {
    try {
      withBusyRetry(() => {
        db.exec("BEGIN IMMEDIATE")
        try {
          work()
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
  }

  return {
    driver: db.driver,
    supportsFts5Trigram: db.supportsFts5Trigram,
    saveBlock(sessionID, block, messages) {
      if (isSessionDeleted(sessionID)) return
      runImmediateTx(() => {
        upsertBlock.run(sessionID, block.id, block.fromId, block.toId, messages.length, Date.now())
        deleteBlockMessages.run(sessionID, block.id)
        for (let index = 0; index < messages.length; index += 1) {
          const msg = messages[index]
          if (msg === undefined) continue
          const stored = toStoredMessage(msg as MessageLike)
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
      })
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
      const scope = parseSearchScope(query, options?.blockID)
      if (scope === undefined) return []
      const { terms, blockKey } = scope
      const limit = clampFiniteInt(options?.limit, 12, 1, 50)
      const offset = clampFiniteInt(options?.offset, 0, 0, Number.MAX_SAFE_INTEGER)
      const sort = options?.sort === "relevance" ? "relevance" : "newest"

      // FTS5 trigram 每个词至少 3 个码点；含短词或多个词时逐词 AND 匹配，避免整句短语命中 0 条喵
      const ftsSessionStmt = sort === "relevance" ? searchFtsSessionRel : searchFtsSessionNewest
      const ftsBlockStmt = sort === "relevance" ? searchFtsBlockRel : searchFtsBlockNewest
      const useFts =
        db.supportsFts5Trigram &&
        ftsSessionStmt !== undefined &&
        ftsBlockStmt !== undefined &&
        canUseFts5Trigram(terms)

      if (useFts) {
        try {
          const matchExpr = buildFts5Query(terms)
          const rows = (
            blockKey !== undefined
              ? ftsBlockStmt.all(matchExpr, sessionID, blockKey, limit, offset, matchExpr)
              : ftsSessionStmt.all(matchExpr, sessionID, limit, offset, matchExpr)
          ) as unknown as readonly {
            readonly session_id: string
            readonly block_id: string
            readonly msg_index: number
            readonly msg_id: string | null
            readonly role: string
            readonly snippet: string
            readonly score: number
          }[]
          return rows.map((row) =>
            toSearchHit(
              row,
              typeof row.snippet === "string" ? row.snippet : "",
              typeof row.score === "number" ? row.score : 0,
            ),
          )
        } catch (error) {
          onFatalError(error)
          // FTS 查询偶发失败时自动回退 LIKE
        }
      }

      try {
        const clauses = buildLikeClauses(terms, blockKey)
        const stmt = getLikeStmt(`
          SELECT session_id, block_id, msg_index, msg_id, role, plain_text
          FROM transcript_messages
          WHERE ${clauses.join(" AND ")}
          ORDER BY id DESC
          LIMIT ? OFFSET ?
        `)
        const patterns = terms.map((term) => escapeLikePattern(term))
        const params: unknown[] =
          blockKey !== undefined
            ? [sessionID, blockKey, ...patterns, limit, offset]
            : [sessionID, ...patterns, limit, offset]
        const rows = stmt.all(...params) as unknown as readonly {
          readonly session_id: string
          readonly block_id: string
          readonly msg_index: number
          readonly msg_id: string | null
          readonly role: string
          readonly plain_text: string
        }[]
        return rows.map((row) => toSearchHit(row, buildSnippet(row.plain_text, terms), 0))
      } catch (error) {
        onFatalError(error)
        return []
      }
    },
    countSearch(sessionID, query, options) {
      const scope = parseSearchScope(query, options?.blockID)
      if (scope === undefined) return 0
      const { terms, blockKey } = scope
      const useFts =
        db.supportsFts5Trigram &&
        countFtsSession !== undefined &&
        countFtsBlock !== undefined &&
        canUseFts5Trigram(terms)
      if (useFts) {
        try {
          const matchExpr = buildFts5Query(terms)
          const row =
            blockKey !== undefined
              ? countFtsBlock.get(matchExpr, sessionID, blockKey)
              : countFtsSession.get(matchExpr, sessionID)
          const cnt = row?.["cnt"]
          return typeof cnt === "number" ? cnt : 0
        } catch (error) {
          onFatalError(error)
        }
      }
      try {
        const clauses = buildLikeClauses(terms, blockKey)
        const stmt = getLikeStmt(`
          SELECT COUNT(*) AS cnt
          FROM transcript_messages
          WHERE ${clauses.join(" AND ")}
        `)
        const patterns = terms.map((term) => escapeLikePattern(term))
        const params: unknown[] = blockKey !== undefined ? [sessionID, blockKey, ...patterns] : [sessionID, ...patterns]
        const row = stmt.get(...params)
        const cnt = row?.["cnt"]
        return typeof cnt === "number" ? cnt : 0
      } catch (error) {
        onFatalError(error)
        return 0
      }
    },
    deleteSession(sessionID) {
      runImmediateTx(() => {
        deleteSessionMsgs.run(sessionID)
        deleteSessionBlocks.run(sessionID)
      })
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
