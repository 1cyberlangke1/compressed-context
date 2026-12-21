/**
 * `search_context` 上下文检索与展开工具（取代旧 `decompress` 与 `checkpoint_tree`）。
 *
 * 模式 1 — 摘要树概览（不传 `query` 和 `block`）：展示所有压缩块的 Dewey 树结构、层级与标题；
 * 模式 2 — 模糊检索（传 `query`）：默认按从新到旧排序，支持 `offset`/`limit`/`sort` 无损翻页，
 *          使用独立 SQLite FTS5 trigram 索引检索已压缩历史原文与摘要；
 * 模式 3 — 块/范围展开（传 `block`）：按层级展开子摘要，或按 `full: true` + `offset`/`limit`/`charOffset`
 *          分页读取完整原文（绝不硬截断，允许模型多次调用看全完整记录）。
 */

import type { Plugin } from "@opencode/plugin"
import * as Schema from "effect/Schema"

import { createDiagnosticHelpers } from "../shared/diagnostic.ts"
import { effectiveDecompressInlineMax, effectiveDecompressTempCap } from "../shared/settings.ts"
import { resolveDecompress } from "./decompress.ts"
import { deliverPaginatedText, formatStoredMessages, renderContextTree } from "./search-context-render.ts"
import { isSubagentSession } from "./session-role.ts"
import { loadServerSettings } from "./settings.ts"
import type { Disposable } from "./settings-rpc.ts"
import { loadState } from "./state.ts"
import { getSemanticRuntime } from "./semantic-engine.ts"
import { getSharedTranscriptDb, type TranscriptSearchDb } from "./transcript-db.ts"

export { renderContextTree }

const DESCRIPTION =
  "Searches and restores compressed conversation history. " +
  "1) No args: checkpoint tree (block ids, tiers, titles). " +
  "2) `query`: fuzzy-search compressed transcripts & summaries (default newest-first; optional `block`, `offset`, `limit`, `sort`: newest|relevance, `charOffset`). " +
  "3) `block` (e.g. `b3`): expand child summaries (`depth`) or original messages (`full: true`, paginated via `offset`, `limit`, `charOffset`). " +
  "Follow `nextOffset`/`nextCharOffset` across calls to read complete records. NEVER read `opencode.db` directly."

const SearchContextInput = Schema.Struct({
  query: Schema.optional(Schema.String),
  block: Schema.optional(Schema.String),
  depth: Schema.optional(Schema.Number),
  full: Schema.optional(Schema.Boolean),
  offset: Schema.optional(Schema.Number),
  limit: Schema.optional(Schema.Number),
  charOffset: Schema.optional(Schema.Number),
  sort: Schema.optional(Schema.String),
})

const SearchContextOutput = Schema.Struct({
  path: Schema.optional(Schema.String),
  tokens: Schema.optional(Schema.Number),
  matches: Schema.optional(Schema.Number),
  total: Schema.optional(Schema.Number),
  nextOffset: Schema.optional(Schema.Number),
  nextCharOffset: Schema.optional(Schema.Number),
  error: Schema.optional(Schema.String),
  code: Schema.optional(Schema.String),
  at: Schema.optional(Schema.String),
  expected: Schema.optional(Schema.String),
  got: Schema.optional(Schema.String),
  excerpt: Schema.optional(Schema.String),
  fix: Schema.optional(Schema.String),
})

const { failure, fromDiagnostic } = createDiagnosticHelpers("search_context", {})

export interface SearchContextOptions {
  readonly db?: TranscriptSearchDb
  readonly inlineMax?: number
  readonly tempCap?: number
  readonly showTokens?: boolean
  readonly defaultSort?: "newest" | "relevance"
  readonly semanticEnabled?: boolean
}

/**
 * 纯逻辑执行入口（供工具与单测复用）。
 */
export async function executeSearchContext(
  input: {
    readonly query?: string | undefined
    readonly block?: string | undefined
    readonly depth?: number | undefined
    readonly full?: boolean | undefined
    readonly offset?: number | undefined
    readonly limit?: number | undefined
    readonly charOffset?: number | undefined
    readonly sort?: string | undefined
  },
  ctx: Plugin.Context,
  sessionID: string,
  options: SearchContextOptions = {},
): Promise<{
  readonly output: {
    readonly path?: string
    readonly tokens?: number
    readonly matches?: number
    readonly total?: number
    readonly nextOffset?: number
    readonly nextCharOffset?: number
    readonly error?: string
    readonly code?: string
    readonly at?: string
    readonly expected?: string
    readonly got?: string
    readonly excerpt?: string
    readonly fix?: string
  }
  readonly content: string
}> {
  const inlineMax = options.inlineMax ?? 10_000
  const tempCap = options.tempCap ?? 50
  const showTokens = options.showTokens !== false
  const rawQuery = input.query?.replaceAll("\0", "").trim()
  const query =
    rawQuery !== undefined && rawQuery.length > 0
      ? Array.from(rawQuery).slice(0, 512).join("")
      : undefined
  const block = input.block?.trim()
  const finiteInt = (value: number | undefined, fallback: number, min: number, max: number): number => {
    const base = value !== undefined && Number.isFinite(value) ? Math.floor(value) : fallback
    return Math.min(max, Math.max(min, base))
  }
  const explicitCharOffset = input.charOffset !== undefined && Number.isFinite(input.charOffset) && input.charOffset > 0
  const charOffset = finiteInt(input.charOffset, 0, 0, Number.MAX_SAFE_INTEGER)

  // 模式 2：关键词模糊检索（默认从新到旧，支持 offset/limit/charOffset 无损翻页）
  if (query !== undefined && query.length > 0) {
    const offset = finiteInt(input.offset, 0, 0, Number.MAX_SAFE_INTEGER)
    const limit = finiteInt(input.limit, 12, 1, 50)
    const sort = input.sort === "relevance" ? "relevance" : input.sort === "newest" ? "newest" : (options.defaultSort ?? "newest")

    let dbHits: ReturnType<TranscriptSearchDb["search"]> = []
    let dbTotal = 0
    try {
      const db = options.db ?? (await getSharedTranscriptDb())
      const blockFilter = block !== undefined && block.length > 0 ? { blockID: block } : {}
      const semanticModel = options.semanticEnabled === true ? getSemanticRuntime().getReadyModel() : undefined
      if (semanticModel !== undefined) {
        const hybrid = db.hybridSearch(sessionID, query, semanticModel, {
          ...blockFilter,
          limit,
          offset,
          sort,
        })
        dbHits = hybrid.hits
        dbTotal = hybrid.total
      } else {
        dbTotal = db.countSearch(sessionID, query, blockFilter)
        if (offset < dbTotal) {
          dbHits = db.search(sessionID, query, {
            ...blockFilter,
            limit,
            offset,
            sort,
          })
        }
      }
    } catch {
      // SQLite 不可用或损坏时优雅降级到摘要检索，绝不崩溃整个工具
    }

    // 同步检索当前会话的摘要块标题/正文（按 order 从新到旧），哪怕原文在迁移中或 SQLite 故障也能命中
    const state = await loadState(ctx.storage, sessionID)
    const lower = query.toLowerCase()
    const allSummaryHits: string[] = []
    const blocksNewestFirst = [...state.blocks].sort((a, b) => b.order - a.order)
    for (const item of blocksNewestFirst) {
      if (block !== undefined && block.length > 0 && item.id !== block) continue
      const summary = item.summary
      let matched = summary.title.toLowerCase().includes(lower)
      if (!matched) {
        if ("format" in summary) {
          matched =
            summary.format === "markdown"
              ? summary.text.toLowerCase().includes(lower)
              : summary.goal.toLowerCase().includes(lower) || summary.text.toLowerCase().includes(lower)
        } else {
          matched = JSON.stringify(summary).toLowerCase().includes(lower)
        }
      }
      if (matched) {
        allSummaryHits.push(`- [summary ${item.id} T${item.tier.toString()}] ${summary.title}`)
      }
    }

    // 摘要命中仅在第 1 页（offset=0）或纯摘要降级翻页时输出，避免每页重复浪费 token
    const summaryOffset = dbTotal === 0 ? offset : 0
    const summaryPage =
      dbTotal === 0
        ? allSummaryHits.slice(summaryOffset, summaryOffset + limit)
        : offset === 0
          ? allSummaryHits.slice(0, limit)
          : []

    const total = dbTotal > 0 ? dbTotal : allSummaryHits.length
    const returned = dbTotal > 0 ? dbHits.length : summaryPage.length

    if (total === 0 && summaryPage.length === 0) {
      return { output: { matches: 0, total: 0 }, content: "No matches." }
    }

    const lines: string[] = []
    if (dbHits.length > 0) {
      const rangeStart = offset + 1
      const rangeEnd = offset + dbHits.length
      lines.push(`Transcript (${rangeStart.toString()}-${rangeEnd.toString()}/${dbTotal.toString()}):`)
      for (const hit of dbHits) {
        lines.push(`- ${hit.blockID}#${hit.msgIndex.toString()} (${hit.role}): ${hit.snippet}`)
      }
    }
    if (summaryPage.length > 0) {
      if (lines.length > 0) lines.push("")
      lines.push(`Summary (${summaryPage.length.toString()}/${allSummaryHits.length.toString()}):`)
      lines.push(...summaryPage)
    }

    const nextOffset = offset + returned < total ? offset + returned : undefined
    if (nextOffset !== undefined) {
      lines.push(`next: offset=${nextOffset.toString()} (${nextOffset.toString()}/${total.toString()})`)
    }

    return deliverPaginatedText({
      body: lines.join("\n"),
      sessionID,
      tag: block ?? "search",
      inlineMax,
      tempCap,
      charOffset,
      explicitCharOffset,
      showTokens,
      extraOutput: {
        matches: returned,
        total,
        ...(nextOffset === undefined ? {} : { nextOffset }),
      },
    })
  }

  // 模式 1：无参数 → 返回压缩块树概览（绝不在 output.inline 重复塞一份浪费 token）
  if (block === undefined || block.length === 0) {
    const state = await loadState(ctx.storage, sessionID)
    const tree = renderContextTree(state, showTokens)
    const text = tree ?? "No compressed checkpoints."
    return {
      output: {},
      content: text,
    }
  }

  // 模式 3A：传了 block + full:true + offset/limit/charOffset → 优先走独立 SQLite 搜索库无损分页读取
  if (input.full === true && (input.offset !== undefined || input.limit !== undefined || explicitCharOffset)) {
    try {
      const db = options.db ?? (await getSharedTranscriptDb())
      if (db.hasBlock(sessionID, block)) {
        const offset = finiteInt(input.offset, 0, 0, Number.MAX_SAFE_INTEGER)
        const limit = finiteInt(input.limit, 30, 1, 200)
        const total = db.countBlockMessages(sessionID, block)
        const slice = db.loadBlockMessages(sessionID, block, { offset, limit })
        const end = slice.length === 0 ? offset : offset + slice.length - 1
        const header = `${block} messages ${offset.toString()}..${end.toString()} of ${total.toString()}`
        const nextOffset = offset + slice.length < total ? offset + slice.length : undefined
        const bodyParts =
          slice.length === 0
            ? [`${block}: no messages in range (total ${total.toString()})`]
            : [header, "", formatStoredMessages(block, slice, offset)]
        if (nextOffset !== undefined) {
          bodyParts.push("", `next: offset=${nextOffset.toString()} (${nextOffset.toString()}/${total.toString()})`)
        }
        return await deliverPaginatedText({
          body: bodyParts.join("\n"),
          header,
          sessionID,
          tag: block,
          inlineMax,
          tempCap,
          charOffset,
          explicitCharOffset,
          showTokens,
          extraOutput: {
            total,
            ...(nextOffset === undefined ? {} : { nextOffset }),
          },
        })
      }
    } catch {
      // SQLite 异常时回退到模式 3B（兼容旧 KV）
    }
  }

  // 模式 3B：按块展开（递归摘要或完整原文，兼容 SQLite 与未迁移的旧 KV）
  const result = await resolveDecompress(
    {
      block,
      ...(input.full === undefined ? {} : { full: input.full }),
      ...(input.depth === undefined ? {} : { depth: input.depth }),
    },
    ctx,
    sessionID,
    { inlineMax, tempCap, showTokens },
  )
  if (result.status === "error") {
    return fromDiagnostic(result.diagnostic)
  }
  return {
    output: {
      ...(result.path === undefined ? {} : { path: result.path }),
      ...(result.tokens === undefined ? {} : { tokens: result.tokens }),
    },
    content: result.inline,
  }
}

/**
 * 输入：服务端插件上下文。
 * 输出：注册 `search_context` 工具，返回注销句柄。
 */
export async function registerSearchContextTool(ctx: Plugin.Context): Promise<Disposable> {
  const registration = await ctx.tool.transform((tools) => {
    tools.add({
      name: "search_context",
      options: { codemode: false },
      description: DESCRIPTION,
      input: SearchContextInput,
      output: SearchContextOutput,
      execute: async (input, toolCtx) => {
        if (await isSubagentSession(ctx, toolCtx.sessionID)) {
          return failure("SUBAGENT_DENIED", "search_context is unavailable in subagent sessions", {
            expected: "a top-level session",
            got: "a subagent session (parentID set)",
            fix: "call search_context from the main session, not from a subagent",
          })
        }
        const settings = await loadServerSettings(ctx)
        if (!settings.enableSearchContextTool) {
          return failure("TOOL_DISABLED", "search_context tool is disabled in settings", {
            expected: "enableSearchContextTool=true",
            got: "enableSearchContextTool=false",
            fix: "turn the search_context tool on in settings, then call again",
          })
        }
        return executeSearchContext(input, ctx, toolCtx.sessionID, {
          inlineMax: effectiveDecompressInlineMax(settings),
          tempCap: effectiveDecompressTempCap(settings),
          showTokens: settings.decompressShowTokens,
          defaultSort: settings.searchDefaultSort,
          semanticEnabled: settings.searchSemanticEnabled,
        })
      },
    })
  })
  return registration
}
