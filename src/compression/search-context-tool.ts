/**
 * `search_context` 双模式上下文检索与展开工具（取代旧 `decompress` 与 `checkpoint_tree`）。
 *
 * 模式 1 — 摘要树概览（不传 `query` 和 `block`）：展示所有压缩块的 Dewey 树结构、层级与标题；
 * 模式 2 — 模糊检索（传 `query`）：使用独立 SQLite FTS5 trigram 索引检索已压缩历史原文与摘要；
 * 模式 3 — 块/范围展开（传 `block`）：按层级展开子摘要，或按 `full: true` / `offset` / `limit`
 *          读取原文消息（超长内容自动落临时文件防爆上下文）。
 */

import type { Plugin } from "@opencode/plugin"
import * as Schema from "effect/Schema"

import { diagnostic, diagnosticResult, type Diagnostic } from "../shared/diagnostic.ts"
import { effectiveDecompressInlineMax, effectiveDecompressTempCap } from "../shared/settings.ts"
import { countText } from "../shared/tokens.ts"
import { resolveDecompress } from "./decompress.ts"
import { isSubagentSession } from "./session-role.ts"
import { loadServerSettings } from "./settings.ts"
import type { Disposable } from "./settings-rpc.ts"
import { loadState, sourceIdsOf, type Block, type State } from "./state.ts"
import { createTempFileStore } from "./temp-files.ts"
import { getSharedTranscriptDb, type TranscriptSearchDb } from "./transcript-db.ts"
import type { StoredMessage } from "./transcript-store.ts"

const DESCRIPTION =
  "Searches and restores compressed conversation history. " +
  "1) Call with no arguments to view the checkpoint tree (block ids, tiers, titles). " +
  "2) Pass `query` to fuzzy-search compressed transcripts and summaries (optionally scoped by `block` and `limit`). " +
  "3) Pass `block` (e.g. `b3`) to expand its child summaries (`depth`) or original messages (`full: true`, optional `offset` & `limit`). " +
  "NEVER query or read `opencode.db` directly — always use `search_context`."

const SearchContextInput = Schema.Struct({
  query: Schema.optional(Schema.String),
  block: Schema.optional(Schema.String),
  depth: Schema.optional(Schema.Number),
  full: Schema.optional(Schema.Boolean),
  offset: Schema.optional(Schema.Number),
  limit: Schema.optional(Schema.Number),
})

const SearchContextOutput = Schema.Struct({
  inline: Schema.optional(Schema.String),
  path: Schema.optional(Schema.String),
  tokens: Schema.optional(Schema.Number),
  matches: Schema.optional(Schema.Number),
  error: Schema.optional(Schema.String),
  code: Schema.optional(Schema.String),
  at: Schema.optional(Schema.String),
  expected: Schema.optional(Schema.String),
  got: Schema.optional(Schema.String),
  excerpt: Schema.optional(Schema.String),
  fix: Schema.optional(Schema.String),
})

function failure(
  code: string,
  summary: string,
  extra?: {
    readonly at?: string
    readonly expected?: string
    readonly got?: string
    readonly excerpt?: string
    readonly fix?: string
  },
) {
  return diagnosticResult(diagnostic({ tool: "search_context", code, summary, ...(extra ?? {}) }), {})
}

function fromDiagnostic(d: Diagnostic) {
  return diagnosticResult(d, {})
}

/** 树里的一行：Dewey 编号 + 块 id + 层级 + 可选 token + 可选标题。 */
interface TreeLine {
  readonly path: string
  readonly block: Block
  readonly tokens: number
  readonly title: string
}

function childrenOf(parent: Block, all: Map<string, Block>): Block[] {
  const ids = sourceIdsOf(parent)
  const children = ids.map((id) => all.get(id)).filter((block): block is Block => block !== undefined)
  return children.sort((left, right) => left.order - right.order)
}

function summaryTitleOf(chain: readonly Block[]): string {
  for (const block of chain) {
    const title = block.summary.title.trim()
    if (title.length > 0) return title
  }
  return ""
}

function subtreeLines(block: Block, path: string, all: Map<string, Block>): TreeLine[] {
  const chain: Block[] = [block]
  let cursor = block
  for (;;) {
    const children = childrenOf(cursor, all)
    if (children.length !== 1) break
    const next = children[0]
    if (next === undefined) break
    cursor = next
    chain.push(cursor)
  }
  const lines: TreeLine[] = []
  if (chain.length >= 3) {
    const tokens = chain.reduce((sum, item) => sum + countText(JSON.stringify(item.summary)), 0)
    const foldedPath = `${path}-${chain.length.toString()}`
    lines.push({ path: foldedPath, block: cursor, tokens, title: summaryTitleOf(chain) })
    childrenOf(cursor, all).forEach((child, index) => {
      lines.push(...subtreeLines(child, `${foldedPath}.${(index + 1).toString()}`, all))
    })
    return lines
  }
  const tokens = countText(JSON.stringify(block.summary))
  lines.push({ path, block, tokens, title: summaryTitleOf([block]) })
  childrenOf(block, all).forEach((child, index) => {
    lines.push(...subtreeLines(child, `${path}.${(index + 1).toString()}`, all))
  })
  return lines
}

/** 渲染压缩块树概览；无块时返回 undefined。 */
export function renderContextTree(state: State, showTokens: boolean): string | undefined {
  const all = new Map(state.blocks.map((block) => [block.id, block]))
  const consumed = new Set<string>()
  for (const block of state.blocks) {
    for (const source of sourceIdsOf(block)) consumed.add(source)
  }
  const roots = state.blocks
    .filter((block) => !consumed.has(block.id))
    .sort((left, right) => left.order - right.order)
  if (roots.length === 0) return undefined

  const lines: TreeLine[] = roots.flatMap((root, index) => subtreeLines(root, (index + 1).toString(), all))
  const total = lines.reduce((sum, line) => sum + line.tokens, 0)
  const body = lines
    .map((line) => {
      const tier = `T${line.block.tier.toString()} {h${line.block.height.toString()}}`
      const tokens = showTokens ? ` ${line.tokens.toString()}` : ""
      const title = line.title.length > 0 ? ` ${line.title}` : ""
      return `${line.path} ${line.block.id}:${tier}${tokens}${title}`
    })
    .join("\n")
  return `${lines.length.toString()} blocks · ≈${total.toString()} tok\n${body}`
}

/** 把范围读取到的 StoredMessage 列表格式化为紧凑可读文本。 */
function formatStoredMessages(blockID: string, messages: readonly StoredMessage[], offset: number): string {
  const lines: string[] = []
  messages.forEach((msg, idx) => {
    const num = offset + idx
    const parts: string[] = []
    for (const part of msg.content) {
      if (part.type === "text" && typeof part.text === "string") {
        parts.push(part.text)
      } else if (part.type === "tool-call") {
        parts.push(`[tool-call ${part.name ?? "tool"}] ${JSON.stringify(part.input ?? {})}`)
      } else if (part.type === "tool-result") {
        parts.push(`[tool-result ${part.name ?? "tool"}] ${JSON.stringify(part.result ?? {})}`)
      } else if (part.type === "media") {
        parts.push(`[media ${part.filename ?? part.media?.source.mediaType ?? "attachment"}]`)
      }
    }
    lines.push(`[${blockID}#${num.toString()}] ${msg.role}: ${parts.join("\n")}`)
  })
  return lines.join("\n\n")
}

export interface SearchContextOptions {
  readonly db?: TranscriptSearchDb
  readonly inlineMax?: number
  readonly tempCap?: number
  readonly showTokens?: boolean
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
  },
  ctx: Plugin.Context,
  sessionID: string,
  options: SearchContextOptions = {},
): Promise<{
  readonly output: {
    readonly inline?: string
    readonly path?: string
    readonly tokens?: number
    readonly matches?: number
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

  // 模式 2：关键词模糊检索（SQLite FTS5 原文 + 内存摘要块兜底）
  if (query !== undefined && query.length > 0) {
    const limit = finiteInt(input.limit, 12, 1, 30)
    let dbHits: ReturnType<TranscriptSearchDb["search"]> = []
    try {
      const db = options.db ?? (await getSharedTranscriptDb())
      dbHits = db.search(sessionID, query, {
        ...(block !== undefined && block.length > 0 ? { blockID: block } : {}),
        limit,
      })
    } catch {
      // SQLite 不可用或损坏时优雅降级到摘要检索，绝不崩溃整个工具
    }

    // 同步检索当前会话的摘要块标题/正文，哪怕某块原文已丢失或还在迁移中也能命中摘要。
    const state = await loadState(ctx.storage, sessionID)
    const lower = query.toLowerCase()
    const summaryHits: string[] = []
    for (const item of state.blocks) {
      if (block !== undefined && block.length > 0 && item.id !== block) continue
      const text = `${item.summary.title}\n${JSON.stringify(item.summary)}`
      if (text.toLowerCase().includes(lower)) {
        summaryHits.push(`- [summary ${item.id} T${item.tier.toString()}] ${item.summary.title}`)
      }
    }

    const lines: string[] = []
    if (dbHits.length > 0) {
      lines.push(`Transcript matches (${dbHits.length.toString()}):`)
      for (const hit of dbHits) {
        lines.push(`- ${hit.blockID}#${hit.msgIndex.toString()} (${hit.role}): ${hit.snippet}`)
      }
    }
    if (summaryHits.length > 0) {
      if (lines.length > 0) lines.push("")
      lines.push(`Summary matches (${summaryHits.length.toString()}):`)
      lines.push(...summaryHits.slice(0, limit))
    }

    const totalMatches = dbHits.length + summaryHits.length
    if (totalMatches === 0) {
      const displayQuery = query.length > 80 ? `${query.slice(0, 80)}…` : query
      const msg = `No matches for "${displayQuery}" in compressed history.`
      return { output: { matches: 0 }, content: msg }
    }

    const body = lines.join("\n")
    const tokens = showTokens ? countText(body) : undefined
    if (body.length > inlineMax) {
      try {
        const tempPath = await createTempFileStore({ cap: tempCap }).writeText(
          sessionID,
          block ?? "search",
          body,
          tempCap,
        )
        const preview = `${body.slice(0, Math.min(inlineMax, 2000))}\n\n... (full ${totalMatches.toString()} matches written to ${tempPath})`
        return {
          output: {
            path: tempPath,
            matches: totalMatches,
            ...(tokens === undefined ? {} : { tokens }),
          },
          content: preview,
        }
      } catch {
        const preview = `${body.slice(0, Math.min(inlineMax, 2000))}\n\n... (truncated ${totalMatches.toString()} matches; temp file write unavailable)`
        return {
          output: {
            matches: totalMatches,
            ...(tokens === undefined ? {} : { tokens }),
          },
          content: preview,
        }
      }
    }
    return {
      output: {
        matches: totalMatches,
        ...(tokens === undefined ? {} : { tokens }),
      },
      content: body,
    }
  }

  // 模式 1：无参数 → 返回压缩块树概览
  if (block === undefined || block.length === 0) {
    const state = await loadState(ctx.storage, sessionID)
    const tree = renderContextTree(state, showTokens)
    const text = tree ?? "No compressed checkpoints in this session."
    return {
      output: { inline: text },
      content: text,
    }
  }

  // 模式 3A：传了 block + offset/limit（且请求原文范围展开）→ 优先走独立 SQLite 搜索库按范围读取
  if (input.full === true && (input.offset !== undefined || input.limit !== undefined)) {
    try {
      const db = options.db ?? (await getSharedTranscriptDb())
      if (db.hasBlock(sessionID, block)) {
        const offset = finiteInt(input.offset, 0, 0, Number.MAX_SAFE_INTEGER)
        const limit = finiteInt(input.limit, 30, 1, 200)
        const total = db.countBlockMessages(sessionID, block)
        const slice = db.loadBlockMessages(sessionID, block, { offset, limit })
        const header = `${block} messages ${offset.toString()}..${(offset + slice.length - 1).toString()} of ${total.toString()}`
        const body = slice.length === 0 ? `${block}: no messages in range (total ${total.toString()})` : `${header}\n\n${formatStoredMessages(block, slice, offset)}`
        const tokens = showTokens ? countText(body) : undefined
        if (body.length > inlineMax) {
          try {
            const tempPath = await createTempFileStore({ cap: tempCap }).writeText(sessionID, block, body, tempCap)
            return {
              output: {
                path: tempPath,
                ...(tokens === undefined ? {} : { tokens }),
              },
              content: `${header}\nOutput exceeded inline limit (${inlineMax.toString()} chars); written to: ${tempPath}`,
            }
          } catch {
            return {
              output: { ...(tokens === undefined ? {} : { tokens }) },
              content: `${body.slice(0, Math.min(inlineMax, 2000))}\n\n... (truncated; temp file write unavailable)`,
            }
          }
        }
        return {
          output: { ...(tokens === undefined ? {} : { tokens }) },
          content: body,
        }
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
        })
      },
    })
  })
  return registration
}
