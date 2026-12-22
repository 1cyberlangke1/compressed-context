/**
 * 独立低内存 SQLite FTS5 历史对话搜索库（Termux / 全平台通用）。
 *
 * 输入：会话 ID、T1 块与原文消息、搜索词或范围读取请求。
 * 输出：毫秒级中英文/代码分词模糊检索（FTS5 trigram + CJK/代码分词 FTS5 + 自动 LIKE 回退）、
 *       可选 1-bit 粗排 + int8 精排覆盖率门控混合检索，以及按块范围展开原文。
 * 预期：
 *   - 独立于宿主 `opencode.db` 存放，不膨胀宿主 KV 表；
 *   - 通过 `sqlite-adapter.ts` 使用内置 `bun:sqlite` / `node:sqlite`，零原生 C++ 依赖；
 *   - 常量低内存（cache_size=-4000 ≈ 4MB、mmap_size=0），支持多会话并发读写；
 *   - 删除会话时级联清理消息、索引、向量与增量 vacuum，防止磁盘无限增长。
 */

import { getBounded, setBounded } from "../shared/bounded.ts"
import { isSessionDeleted } from "./deleted-sessions.ts"
import { withGroupProgress } from "./progress.ts"
import {
  dotInt8,
  hammingSimilarity1Bit,
  mergeCoverageGatedHybrid,
  shortMessageVectorDamping,
  tokenizeForSearch,
  type RankedCandidate,
} from "./search-tokenize.ts"
import type { BlinkStaticModel } from "./semantic-engine.ts"
import { resolveDataPath } from "./semantic-model-download.ts"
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

export { extractMessagePlainText }

/** 将 TypedArray 零拷贝视作 Uint8Array BLOB 视图，供 SQLite 读写复用。 */
export function toByteView(arr: ArrayBufferView): Uint8Array {
  return new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength)
}

interface VectorUpsertRow {
  readonly msgId: number
  readonly sessionID: string
  readonly modelId: string
  readonly vec1Bit: Uint8Array
  readonly vecInt8: Uint8Array
}

interface UnindexedMessageRow {
  readonly id: number
  readonly sessionID: string
  readonly plainText: string
}

interface TranscriptMessageRow {
  readonly id: number
  readonly session_id: string
  readonly block_id: string
  readonly msg_index: number
  readonly msg_id: string | null
  readonly role: string
  readonly plain_text: string
}

interface TokenFtsRow extends TranscriptMessageRow {
  readonly search_tokens: string
  readonly score: number
}

/** 独立搜索库接口。 */
export interface TranscriptSearchDb {
  readonly driver: "bun:sqlite" | "node:sqlite"
  readonly supportsFts5Trigram: boolean
  /** 写入/覆盖一个 T1 块的全部原文消息并同步更新 FTS5 与（若已就绪）向量索引。 */
  saveBlock(
    sessionID: string,
    block: Pick<Block, "id" | "fromId" | "toId">,
    messages: readonly (MessageLike | StoredMessage)[],
    semanticModel?: BlinkStaticModel,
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
  /** 在指定会话内按关键词模糊检索（中英文与代码子词均支持，默认从新到旧排序并支持翻页）。 */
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
  /** 覆盖率门控零掉点混合检索（BM25 + 1-bit 粗排 + int8 精排，默认仍按最新优先返回）。 */
  hybridSearch(
    sessionID: string,
    query: string,
    model: BlinkStaticModel,
    options?: {
      readonly blockID?: string
      readonly limit?: number
      readonly offset?: number
      readonly sort?: "newest" | "relevance"
    },
  ): { readonly hits: readonly TranscriptSearchHit[]; readonly total: number }
  /** 统计指定会话/块内命中关键词的消息总数（用于无损翻页）。 */
  countSearch(
    sessionID: string,
    query: string,
    options?: { readonly blockID?: string },
  ): number
  /** 为旧库历史消息后台补齐 search_tokens 分词索引（带分组进度条）。 */
  backfillSearchTokens(signal?: AbortSignal): Promise<number>
  /** 统计指定模型尚未建立向量的消息条数。 */
  countUnindexedVectors(modelId: string): number
  /** 按最新优先读取一批尚未建立向量的消息。 */
  listUnindexedVectors(modelId: string, limit: number, beforeId?: number): readonly UnindexedMessageRow[]
  /** 批量写入或更新消息的 1-bit + int8 向量。 */
  upsertVectors(rows: readonly VectorUpsertRow[]): void
  /** 清空进程内 1-bit 向量粗排缓存（关闭语义开关时同步释放内存）。 */
  clearVectorCache(): void
  /** 删除整个会话的全部索引、向量与原文并执行增量回收。 */
  deleteSession(sessionID: string): void
  /** 关闭数据库连接。 */
  close(): void
}

function asUint8Array(raw: unknown): Uint8Array | undefined {
  if (raw instanceof Uint8Array) return raw
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  }
  return undefined
}

const IN_BUCKETS = [1, 8, 32, 64, 128, 200] as const

/** 将 IN (...) 列表按固定档位填充尾元素，避免 SQLite 动态语句缓存因长度抖动被刷爆。 */
function bucketInIds(ids: readonly number[]): { readonly placeholders: string; readonly params: number[] } {
  const len = ids.length
  const bucket = IN_BUCKETS.find((b) => b >= len) ?? len
  const last = ids[len - 1] ?? 0
  const params = ids.slice()
  while (params.length < bucket) params.push(last)
  return {
    placeholders: params.map(() => "?").join(","),
    params,
  }
}

function bytesToUint32Array(bytes: Uint8Array): Uint32Array {
  if (bytes.byteOffset % 4 === 0 && bytes.byteLength % 4 === 0) {
    return new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)
  }
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return new Uint32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4))
}

function buildUniqueTokenFtsQuery(query: string): { readonly expr: string; readonly uniqueTokens: string[] } | undefined {
  const raw = tokenizeForSearch(query)
  if (raw.length === 0) return undefined
  const seen = new Set<string>()
  const uniqueTokens: string[] = []
  for (const tok of raw) {
    if (seen.has(tok)) continue
    seen.add(tok)
    uniqueTokens.push(tok)
    if (uniqueTokens.length >= 24) break
  }
  if (uniqueTokens.length === 0) return undefined
  return {
    expr: buildFts5Query(uniqueTokens),
    uniqueTokens,
  }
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
    if (isFatalSqliteError(error) && sharedDbPath === dbPath) {
      void closeSharedTranscriptDb()
    }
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
    countMissingTokens,
    listMissingTokens,
    updateMessageTokens,
    upsertVector,
    countUnindexedVectors: countUnindexedVecStmt,
    listUnindexedVectors: listUnindexedVecStmt,
    listSessionVectors1Bit,
    listBlockVectors1Bit,
    searchFtsSessionNewest,
    searchFtsBlockNewest,
    searchFtsSessionRel,
    searchFtsBlockRel,
    countFtsSession,
    countFtsBlock,
    searchTokensSessionNewest,
    searchTokensBlockNewest,
    searchTokensSessionRel,
    searchTokensBlockRel,
    countTokensSession,
    countTokensBlock,
  } = statements

  interface Packed1BitCache {
    readonly ids: Int32Array
    readonly bits: Uint32Array
    readonly wordsPerVec: number
  }
  const vec1BitCache = new Map<string, Packed1BitCache>()
  const invalidateSessionVecCache = (sessionID: string): void => {
    const prefix = `${sessionID}\u001f`
    for (const key of vec1BitCache.keys()) {
      if (key.startsWith(prefix)) vec1BitCache.delete(key)
    }
  }
  const getPacked1Bit = (
    sessionID: string,
    blockKey: string | undefined,
    modelId: string,
    wordsPerVec: number,
  ): Packed1BitCache => {
    const key = `${sessionID}\u001f${blockKey ?? "*"}\u001f${modelId}`
    const cached = getBounded(vec1BitCache, key)
    if (cached?.wordsPerVec === wordsPerVec) return cached
    const vecRows = (
      blockKey !== undefined
        ? listBlockVectors1Bit.all(sessionID, blockKey, modelId)
        : listSessionVectors1Bit.all(sessionID, modelId)
    ) as unknown as readonly { readonly msg_id: number; readonly vec_1bit: unknown }[]
    const validIds: number[] = []
    const validChunks: Uint32Array[] = []
    for (const row of vecRows) {
      const bytes = asUint8Array(row.vec_1bit)
      if (bytes === undefined || bytes.byteLength < wordsPerVec * 4) continue
      validIds.push(row.msg_id)
      validChunks.push(bytesToUint32Array(bytes))
    }
    const count = validIds.length
    const ids = new Int32Array(count)
    const bits = new Uint32Array(count * wordsPerVec)
    for (let i = 0; i < count; i += 1) {
      ids[i] = validIds[i] ?? 0
      const chunk = validChunks[i]
      if (chunk !== undefined) {
        bits.set(chunk.subarray(0, wordsPerVec), i * wordsPerVec)
      }
    }
    const packed: Packed1BitCache = { ids, bits, wordsPerVec }
    setBounded(vec1BitCache, key, packed, 16)
    return packed
  }

  const dynamicStmtCache = new Map<string, ReturnType<SqliteDatabase["prepare"]>>()
  const finalizeQuietly = (stmt: ReturnType<SqliteDatabase["prepare"]>): void => {
    try {
      const s = stmt as { finalize?: () => void }
      if (typeof s.finalize === "function") s.finalize()
    } catch {
      // best effort
    }
  }
  const getCachedStmt = (sql: string): ReturnType<SqliteDatabase["prepare"]> => {
    const cached = getBounded(dynamicStmtCache, sql)
    if (cached !== undefined) return cached
    const prepared = db.prepare(sql)
    while (dynamicStmtCache.size >= 64) {
      const oldestKey = dynamicStmtCache.keys().next().value
      if (oldestKey === undefined) break
      const oldest = dynamicStmtCache.get(oldestKey)
      dynamicStmtCache.delete(oldestKey)
      if (oldest !== undefined) finalizeQuietly(oldest)
    }
    dynamicStmtCache.set(sql, prepared)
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

  const prepareTokenFts = (
    query: string,
    stmt: ReturnType<SqliteDatabase["prepare"]> | undefined,
  ): { readonly expr: string; readonly stmt: ReturnType<SqliteDatabase["prepare"]> } | undefined => {
    const tokenQuery = buildUniqueTokenFtsQuery(query)
    if (tokenQuery === undefined || stmt === undefined) return undefined
    return { expr: tokenQuery.expr, stmt }
  }

  const queryTokenFts = (
    sessionID: string,
    query: string,
    blockKey: string | undefined,
    limit: number,
    offset: number,
    sort: "newest" | "relevance",
  ): readonly TokenFtsRow[] => {
    const stmt =
      blockKey !== undefined
        ? sort === "relevance"
          ? searchTokensBlockRel
          : searchTokensBlockNewest
        : sort === "relevance"
          ? searchTokensSessionRel
          : searchTokensSessionNewest
    const tokenReq = prepareTokenFts(query, stmt)
    if (tokenReq === undefined) return []
    try {
      return (
        blockKey !== undefined
          ? tokenReq.stmt.all(tokenReq.expr, sessionID, blockKey, limit, offset)
          : tokenReq.stmt.all(tokenReq.expr, sessionID, limit, offset)
      ) as unknown as readonly TokenFtsRow[]
    } catch (error) {
      onFatalError(error)
      return []
    }
  }

  const prepareLikeQuery = (
    sessionID: string,
    terms: readonly string[],
    blockKey: string | undefined,
  ): { readonly where: string; readonly params: unknown[] } => {
    const patterns = terms.map((term) => escapeLikePattern(term))
    return {
      where: buildLikeClauses(terms, blockKey).join(" AND "),
      params: blockKey !== undefined ? [sessionID, blockKey, ...patterns] : [sessionID, ...patterns],
    }
  }

  const searchInternal: TranscriptSearchDb["search"] = (sessionID, query, options) => {
    const scope = parseSearchScope(query, options?.blockID)
    if (scope === undefined) return []
    const { terms, blockKey } = scope
    const limit = clampFiniteInt(options?.limit, 12, 1, 50)
    const offset = clampFiniteInt(options?.offset, 0, 0, Number.MAX_SAFE_INTEGER)
    const sort = options?.sort === "relevance" ? "relevance" : "newest"

    // 1. 优先使用 trigram FTS5（当每个词 >= 3 码点，保持微秒/毫秒级基准与精确子串高亮）
    const ftsSessionStmt = sort === "relevance" ? searchFtsSessionRel : searchFtsSessionNewest
    const ftsBlockStmt = sort === "relevance" ? searchFtsBlockRel : searchFtsBlockNewest
    const useTrigram =
      db.supportsFts5Trigram &&
      ftsSessionStmt !== undefined &&
      ftsBlockStmt !== undefined &&
      canUseFts5Trigram(terms)

    if (useTrigram) {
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
        if (rows.length > 0) {
          return rows.map((row) =>
            toSearchHit(
              row,
              typeof row.snippet === "string" ? row.snippet : "",
              typeof row.score === "number" ? row.score : 0,
            ),
          )
        }
        if (offset > 0) {
          const countRow =
            blockKey !== undefined
              ? countFtsBlock?.get(matchExpr, sessionID, blockKey)
              : countFtsSession?.get(matchExpr, sessionID)
          if (typeof countRow?.["cnt"] === "number" && countRow["cnt"] > 0) return []
        }
        // 查询含被分词器剥离的符号/非 ASCII 字母或词内标点时，禁止回退到 token FTS 以防误匹配。
        // 仅带外围 CJK 标点（如「缓存。」「错误：超时」）且词项含 bigram 时仍正常回退。
        if (
          terms.some((term) => {
            if (!/[^A-Za-z0-9_\u4e00-\u9fff\u3400-\u4dbf]/.test(term)) return false
            for (const ch of term) {
              if (/[\p{L}\p{N}]/u.test(ch) && !/[A-Za-z0-9_\u4e00-\u9fff\u3400-\u4dbf]/.test(ch)) return true
            }
            if (/[A-Za-z0-9_]["'`+*/\\:=<>@#$%^&|-][A-Za-z0-9_]/.test(term)) return true
            const tokens = tokenizeForSearch(term)
            return tokens.length > 0 && tokens.every((token) => token.length < 2)
          })
        ) {
          return []
        }
      } catch (error) {
        onFatalError(error)
      }
    }

    // 2. CJK unigram+bigram 与代码 camelCase/snake_case 分词 FTS5（解决 2 字中文与代码子词，且有 BM25 排序）
    const tokenRows = queryTokenFts(sessionID, query, blockKey, limit, offset, sort)
    if (tokenRows.length > 0) {
      return tokenRows.map((row) =>
        toSearchHit(row, buildSnippet(row.plain_text, terms), typeof row.score === "number" ? row.score : 0),
      )
    }
    if (offset > 0) {
      const tokenCountReq = prepareTokenFts(query, blockKey !== undefined ? countTokensBlock : countTokensSession)
      if (tokenCountReq !== undefined) {
        try {
          const countRow =
            blockKey !== undefined
              ? tokenCountReq.stmt.get(tokenCountReq.expr, sessionID, blockKey)
              : tokenCountReq.stmt.get(tokenCountReq.expr, sessionID)
          if (typeof countRow?.["cnt"] === "number" && countRow["cnt"] > 0) return []
        } catch (error) {
          onFatalError(error)
        }
      }
    }

    // 3. 最终回退 LIKE（兼容纯符号片段或极端短串）
    try {
      const like = prepareLikeQuery(sessionID, terms, blockKey)
      const stmt = getCachedStmt(`
        SELECT session_id, block_id, msg_index, msg_id, role, plain_text
        FROM transcript_messages
        WHERE ${like.where}
        ORDER BY id DESC
        LIMIT ? OFFSET ?
      `)
      const rows = stmt.all(...like.params, limit, offset) as unknown as readonly Omit<TranscriptMessageRow, "id">[]
      return rows.map((row) => toSearchHit(row, buildSnippet(row.plain_text, terms), 0))
    } catch (error) {
      onFatalError(error)
      return []
    }
  }

  const countSearchInternal: TranscriptSearchDb["countSearch"] = (sessionID, query, options) => {
    const scope = parseSearchScope(query, options?.blockID)
    if (scope === undefined) return 0
    const { terms, blockKey } = scope
    const useTrigram =
      db.supportsFts5Trigram &&
      countFtsSession !== undefined &&
      countFtsBlock !== undefined &&
      canUseFts5Trigram(terms)
    if (useTrigram) {
      try {
        const matchExpr = buildFts5Query(terms)
        const row =
          blockKey !== undefined
            ? countFtsBlock.get(matchExpr, sessionID, blockKey)
            : countFtsSession.get(matchExpr, sessionID)
        const cnt = row?.["cnt"]
        if (typeof cnt === "number" && cnt > 0) return cnt
        if (
          terms.some((term) => {
            if (!/[^A-Za-z0-9_\u4e00-\u9fff\u3400-\u4dbf]/.test(term)) return false
            for (const ch of term) {
              if (/[\p{L}\p{N}]/u.test(ch) && !/[A-Za-z0-9_\u4e00-\u9fff\u3400-\u4dbf]/.test(ch)) return true
            }
            if (/[A-Za-z0-9_]["'`+*/\\:=<>@#$%^&|-][A-Za-z0-9_]/.test(term)) return true
            const tokens = tokenizeForSearch(term)
            return tokens.length > 0 && tokens.every((token) => token.length < 2)
          })
        ) {
          return 0
        }
      } catch (error) {
        onFatalError(error)
      }
    }
    const tokenReq = prepareTokenFts(query, blockKey !== undefined ? countTokensBlock : countTokensSession)
    if (tokenReq !== undefined) {
      try {
        const row =
          blockKey !== undefined
            ? tokenReq.stmt.get(tokenReq.expr, sessionID, blockKey)
            : tokenReq.stmt.get(tokenReq.expr, sessionID)
        const cnt = row?.["cnt"]
        if (typeof cnt === "number" && cnt > 0) return cnt
      } catch (error) {
        onFatalError(error)
      }
    }
    try {
      const like = prepareLikeQuery(sessionID, terms, blockKey)
      const stmt = getCachedStmt(`
        SELECT COUNT(*) AS cnt
        FROM transcript_messages
        WHERE ${like.where}
      `)
      const row = stmt.get(...like.params)
      const cnt = row?.["cnt"]
      return typeof cnt === "number" ? cnt : 0
    } catch (error) {
      onFatalError(error)
      return 0
    }
  }

  return {
    driver: db.driver,
    supportsFts5Trigram: db.supportsFts5Trigram,
    saveBlock(sessionID, block, messages, semanticModel) {
      if (isSessionDeleted(sessionID)) return
      const prepared: {
        readonly index: number
        readonly msgId: string | null
        readonly role: string
        readonly contentJson: string
        readonly plain: string
        readonly tokens: string
        readonly vec1Bit?: Uint8Array
        readonly vecInt8?: Uint8Array
      }[] = []
      for (let index = 0; index < messages.length; index += 1) {
        const msg = messages[index]
        if (msg === undefined) continue
        const stored = toStoredMessage(msg as MessageLike)
        const plain = extractMessagePlainText(stored)
        const tokens = tokenizeForSearch(plain).join(" ")
        let vec1Bit: Uint8Array | undefined
        let vecInt8: Uint8Array | undefined
        if (semanticModel !== undefined && plain.length > 0) {
          const encoded = semanticModel.encode(plain)
          if (encoded !== undefined) {
            vec1Bit = toByteView(encoded.vec1Bit)
            vecInt8 = toByteView(encoded.vecInt8)
          }
        }
        prepared.push({
          index,
          msgId: stored.id ?? null,
          role: stored.role,
          contentJson: JSON.stringify(stored),
          plain,
          tokens,
          ...(vec1Bit === undefined ? {} : { vec1Bit }),
          ...(vecInt8 === undefined ? {} : { vecInt8 }),
        })
      }
      if (isSessionDeleted(sessionID)) return
      runImmediateTx(() => {
        upsertBlock.run(sessionID, block.id, block.fromId, block.toId, messages.length, Date.now())
        deleteBlockMessages.run(sessionID, block.id)
        for (const item of prepared) {
          const inserted = insertMessage.get(
            sessionID,
            block.id,
            item.index,
            item.msgId,
            item.role,
            item.contentJson,
            item.plain,
            item.tokens,
          )
          const rowId = inserted?.["id"]
          if (
            semanticModel !== undefined &&
            typeof rowId === "number" &&
            item.vec1Bit !== undefined &&
            item.vecInt8 !== undefined
          ) {
            upsertVector.run(rowId, sessionID, semanticModel.modelId, item.vec1Bit, item.vecInt8, rowId)
          }
        }
      })
      invalidateSessionVecCache(sessionID)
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
    search: searchInternal,
    countSearch: countSearchInternal,
    hybridSearch(sessionID, query, model, options) {
      const scope = parseSearchScope(query, options?.blockID)
      if (scope === undefined) return { hits: [], total: 0 }
      const { terms, blockKey } = scope
      const limit = clampFiniteInt(options?.limit, 12, 1, 50)
      const offset = clampFiniteInt(options?.offset, 0, 0, Number.MAX_SAFE_INTEGER)
      const sort = options?.sort === "relevance" ? "relevance" : "newest"

      const fallbackSearch = () => ({
        hits: searchInternal(sessionID, query, options),
        total: countSearchInternal(sessionID, query, blockKey === undefined ? {} : { blockID: blockKey }),
      })

      const qVec = model.encode(query)
      if (qVec === undefined) return fallbackSearch()

      try {
      // 1. 召回 BM25 候选（使用分词 FTS5 按相关度取 Top 100，并计算 Top-1 覆盖率）
      const bm25Rows = queryTokenFts(sessionID, query, blockKey, 100, 0, "relevance")
      const queryToks = buildUniqueTokenFtsQuery(query)?.uniqueTokens ?? []
      let bm25TopCoverage = 0
      if (bm25Rows.length > 0 && queryToks.length > 0) {
        const topDocToks = new Set((bm25Rows[0]?.search_tokens ?? "").split(" "))
        let matched = 0
        for (const qt of queryToks) {
          if (topDocToks.has(qt)) matched += 1
        }
        bm25TopCoverage = matched / queryToks.length
      }
      const bm25Candidates: RankedCandidate[] = bm25Rows.map((row) => ({
        id: row.id,
        // FTS5 bm25() 越负越相关，转为正分越大越相关
        score: Math.max(1e-6, -row.score),
      }))

      // 1b. 若分词 FTS5 未命中但 trigram 可命中精确子串（如版本号/URL 片段），补充 BM25 候选
      if (bm25Candidates.length === 0 && db.supportsFts5Trigram && canUseFts5Trigram(terms)) {
        const triStmt = blockKey !== undefined ? searchFtsBlockRel : searchFtsSessionRel
        if (triStmt !== undefined) {
          try {
            const matchExpr = buildFts5Query(terms)
            const triRows = (
              blockKey !== undefined
                ? triStmt.all(matchExpr, sessionID, blockKey, 50, 0, matchExpr)
                : triStmt.all(matchExpr, sessionID, 50, 0, matchExpr)
            ) as unknown as readonly { readonly id: number; readonly score: number }[]
            for (const row of triRows) {
              bm25Candidates.push({ id: row.id, score: Math.max(1e-6, -row.score) })
            }
            if (triRows.length > 0) bm25TopCoverage = 1
          } catch {
            // ignore
          }
        }
      }

      // 2. 1-bit XOR + popcount 紧凑内存数组大范围粗排 Top 200（32 B/条，10 万条仅 3.2 MB）
      const wordsPerVec = qVec.vec1Bit.length
      const packed = getPacked1Bit(sessionID, blockKey, model.modelId, wordsPerVec)
      if (packed.ids.length === 0) return fallbackSearch()

      const coarse: { readonly id: number; readonly ham: number }[] = []
      for (let i = 0; i < packed.ids.length; i += 1) {
        coarse.push({
          id: packed.ids[i] ?? 0,
          ham: hammingSimilarity1Bit(qVec.vec1Bit, packed.bits, i * wordsPerVec, wordsPerVec),
        })
      }
      coarse.sort((a, b) => b.ham - a.ham)
      const topCoarseIds = coarse.slice(0, 200).map((item) => item.id)

      // 3. 仅对 Top-200 从 SQLite 读取 int8 向量与正文长度做精确点积精排（带超短消息平滑防噪音）
      const vectorCandidates: RankedCandidate[] = []
      if (topCoarseIds.length > 0) {
        const { placeholders, params: idParams } = bucketInIds(topCoarseIds)
        const int8Stmt = getCachedStmt(
          `SELECT v.msg_id, v.vec_int8, LENGTH(m.plain_text) AS text_len
           FROM transcript_vectors v
           JOIN transcript_messages m ON m.id = v.msg_id
           WHERE v.model_id = ? AND v.msg_id IN (${placeholders})`,
        )
        const int8Rows = int8Stmt.all(model.modelId, ...idParams) as unknown as readonly {
          readonly msg_id: number
          readonly vec_int8: unknown
          readonly text_len: number
        }[]
        const normDiv = 127 * 127
        for (const row of int8Rows) {
          const bytes = asUint8Array(row.vec_int8)
          if (bytes?.byteLength !== model.dim) continue
          const vec = new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
          const cosine = dotInt8(qVec.vecInt8, vec) / normDiv
          if (cosine > 0.15) {
            vectorCandidates.push({
              id: row.msg_id,
              score: cosine * shortMessageVectorDamping(row.text_len),
            })
          }
        }
        vectorCandidates.sort((a, b) => b.score - a.score)
      }

      // 4. 覆盖率门控零掉点混合融合（固定候选池 100，保证分页翻页时 total 不漂移）
      const poolLimit = 100
      const merged = mergeCoverageGatedHybrid({
        bm25: bm25Candidates,
        vector: vectorCandidates,
        bm25TopCoverage,
        limit: poolLimit,
      })
      if (merged.length === 0) return { hits: [], total: 0 }

      // 5. 过滤弱相关边缘噪音后再排序，避免 newest 模式下最新噪音把真正命中的结果挤到后页
      const topMergedScore = merged[0]?.score ?? 0
      const bm25IdSet = new Set(bm25Candidates.map((c) => c.id))
      const minKeepScore = bm25TopCoverage >= 0.3 ? topMergedScore * 0.55 : topMergedScore * 0.45
      const qualified = merged.filter((item) => bm25IdSet.has(item.id) || item.score >= minKeepScore)
      const ordered = sort === "newest" ? [...qualified].sort((a, b) => b.id - a.id) : qualified
      const page = ordered.slice(offset, offset + limit)
      if (page.length === 0) return { hits: [], total: ordered.length }

      const pageIds = page.map((item) => item.id)
      const { placeholders: msgPlaceholders, params: msgIdParams } = bucketInIds(pageIds)
      const msgStmt = getCachedStmt(
          `SELECT id, session_id, block_id, msg_index, msg_id, role, plain_text FROM transcript_messages WHERE id IN (${msgPlaceholders})`,
        )
        const msgRows = msgStmt.all(...msgIdParams) as unknown as readonly TranscriptMessageRow[]
        const byId = new Map<number, TranscriptMessageRow>()
        for (const row of msgRows) byId.set(row.id, row)

        const hits: TranscriptSearchHit[] = []
        for (const item of page) {
          const row = byId.get(item.id)
          if (row === undefined) continue
          hits.push(toSearchHit(row, buildSnippet(row.plain_text, terms), item.score))
        }
        return { hits, total: ordered.length }
      } catch (error) {
        onFatalError(error)
        throw error
      }
    },
    async backfillSearchTokens(signal) {
      const cntRow = countMissingTokens.get()
      const total = typeof cntRow?.["cnt"] === "number" ? cntRow["cnt"] : 0
      if (total <= 0) return 0
      let done = 0
      await withGroupProgress(
        { id: "fts-token-backfill", group: "indexing", label: "Search index" },
        async (report) => {
          report(0, `0/${total.toString()}`)
          for (;;) {
            if (signal?.aborted === true) break
            const rows = listMissingTokens.all(512) as unknown as readonly {
              readonly id: number
              readonly plain_text: string
            }[]
            if (rows.length === 0) break
            runImmediateTx(() => {
              for (const row of rows) {
                const toks = tokenizeForSearch(row.plain_text).join(" ")
                updateMessageTokens.run(toks.length > 0 ? toks : " ", row.id)
              }
            })
            done += rows.length
            report(Math.min(1, done / Math.max(total, done)), `${done.toString()}/${Math.max(total, done).toString()}`)
            await new Promise<void>((resolve) => {
              setImmediate(resolve)
            })
          }
        },
      )
      return done
    },
    countUnindexedVectors(modelId) {
      const row = countUnindexedVecStmt.get(modelId)
      const cnt = row?.["cnt"]
      return typeof cnt === "number" ? cnt : 0
    },
    listUnindexedVectors(modelId, limit, beforeId) {
      const cursor = beforeId ?? null
      const rows = listUnindexedVecStmt.all(modelId, cursor, cursor, clampFiniteInt(limit, 64, 1, 500)) as unknown as readonly {
        readonly id: number
        readonly session_id: string
        readonly plain_text: string
      }[]
      return rows.map((r) => ({ id: r.id, sessionID: r.session_id, plainText: r.plain_text }))
    },
    upsertVectors(rows) {
      if (rows.length === 0) return
      const touched = new Set<string>()
      runImmediateTx(() => {
        for (const r of rows) {
          touched.add(r.sessionID)
          upsertVector.run(r.msgId, r.sessionID, r.modelId, r.vec1Bit, r.vecInt8, r.msgId)
        }
      })
      for (const sid of touched) invalidateSessionVecCache(sid)
    },
    clearVectorCache() {
      vec1BitCache.clear()
    },
    deleteSession(sessionID) {
      invalidateSessionVecCache(sessionID)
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
      vec1BitCache.clear()
      for (const stmt of dynamicStmtCache.values()) finalizeQuietly(stmt)
      dynamicStmtCache.clear()
      db.close()
    },
  }
}

/** 默认搜索库文件路径：独立于 opencode.db，Termux 与桌面平台通用。 */
export function defaultSearchDbPath(): string {
  const env = process.env["OPENCODE_COMPRESSED_CONTEXT_DB"]?.trim()
  if (env !== undefined && env.length > 0) return env
  return resolveDataPath("search-index.sqlite")
}

let sharedDbPromise: Promise<TranscriptSearchDb> | undefined
let sharedDbPath: string | undefined

/** 获取进程级共享的独立搜索库单例；路径变更时自动重开。 */
export function getSharedTranscriptDb(dbPath = defaultSearchDbPath()): Promise<TranscriptSearchDb> {
  if (sharedDbPromise !== undefined && sharedDbPath === dbPath) {
    return sharedDbPromise
  }
  const previous = sharedDbPromise
  if (previous !== undefined) {
    void previous.then((oldDb) => { oldDb.close() }).catch(() => undefined)
  }
  sharedDbPath = dbPath
  const next = openTranscriptSearchDb(dbPath).catch((error: unknown) => {
    if (sharedDbPromise === next) {
      sharedDbPromise = undefined
      sharedDbPath = undefined
    }
    throw error
  })
  sharedDbPromise = next
  return next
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
