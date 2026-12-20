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

function subtreeLines(block: Block, path: string, all: Map<string, Block>, visited: Set<string>): TreeLine[] {
  if (visited.has(block.id)) return []
  visited.add(block.id)
  const chain: Block[] = [block]
  let cursor = block
  for (;;) {
    const children = childrenOf(cursor, all)
    if (children.length !== 1) break
    const next = children[0]
    if (next === undefined || visited.has(next.id)) break
    visited.add(next.id)
    cursor = next
    chain.push(cursor)
  }
  const lines: TreeLine[] = []
  if (chain.length >= 3) {
    const tokens = chain.reduce((sum, item) => sum + item.summaryTokens, 0)
    const foldedPath = `${path}-${chain.length.toString()}`
    lines.push({ path: foldedPath, block: cursor, tokens, title: summaryTitleOf(chain) })
    childrenOf(cursor, all).forEach((child, index) => {
      lines.push(...subtreeLines(child, `${foldedPath}.${(index + 1).toString()}`, all, visited))
    })
    return lines
  }
  lines.push({ path, block, tokens: block.summaryTokens, title: summaryTitleOf([block]) })
  childrenOf(block, all).forEach((child, index) => {
    lines.push(...subtreeLines(child, `${path}.${(index + 1).toString()}`, all, visited))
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

  const visited = new Set<string>()
  const lines: TreeLine[] = roots.flatMap((root, index) =>
    subtreeLines(root, (index + 1).toString(), all, visited),
  )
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

/** 按字符窗口无损分页（绝不硬截断，允许模型通过 charOffset 读完 100% 内容）。 */
async function deliverPaginatedText(params: {
  readonly body: string
  readonly header?: string
  readonly sessionID: string
  readonly tag: string
  readonly inlineMax: number
  readonly tempCap: number
  readonly charOffset: number
  readonly explicitCharOffset: boolean
  readonly showTokens: boolean
  readonly extraOutput?: {
    readonly matches?: number
    readonly total?: number
    readonly nextOffset?: number
  }
}): Promise<{
  readonly output: {
    readonly path?: string
    readonly tokens?: number
    readonly matches?: number
    readonly total?: number
    readonly nextOffset?: number
    readonly nextCharOffset?: number
  }
  readonly content: string
}> {
  const { body, header, sessionID, tag, inlineMax, tempCap, charOffset, explicitCharOffset, showTokens, extraOutput } = params
  const tokens = showTokens ? countText(body) : undefined

  // 显式传了 charOffset，或内容超 inlineMax 时：
  // 1) 未显式传 charOffset 且超出 inlineMax → 先写完整临时文件并同时给出第一页无损窗口，
  //    模型既可以用 read 读完整文件，也可以直接传 charOffset 翻下一页！
  if (explicitCharOffset || body.length > inlineMax) {
    const safeStart = Math.min(charOffset, body.length)
    const slice = body.slice(safeStart, safeStart + inlineMax)
    const nextCharOffset = safeStart + slice.length < body.length ? safeStart + slice.length : undefined

    let tempPath: string | undefined
    if (!explicitCharOffset && body.length > inlineMax) {
      try {
        tempPath = await createTempFileStore({ cap: tempCap }).writeText(sessionID, tag, body, tempCap)
      } catch {
        tempPath = undefined
      }
    }

    const footerParts: string[] = []
    if (nextCharOffset !== undefined) {
      footerParts.push(`next: charOffset=${nextCharOffset.toString()} (${(safeStart + slice.length).toString()}/${body.length.toString()} chars)`)
    }
    if (tempPath !== undefined) {
      footerParts.push(`written to: ${tempPath}`)
    }
    const prefix = header !== undefined && explicitCharOffset ? `${header}\n` : ""
    const footer = footerParts.length > 0 ? `\n\n[${footerParts.join(" · ")}]` : ""
    return {
      output: {
        ...(extraOutput ?? {}),
        ...(tempPath === undefined ? {} : { path: tempPath }),
        ...(tokens === undefined ? {} : { tokens }),
        ...(nextCharOffset === undefined ? {} : { nextCharOffset }),
      },
      content: `${prefix}${slice}${footer}`,
    }
  }

  return {
    output: {
      ...(extraOutput ?? {}),
      ...(tokens === undefined ? {} : { tokens }),
    },
    content: body,
  }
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
    const sort = input.sort === "relevance" ? "relevance" : "newest"

    let dbHits: ReturnType<TranscriptSearchDb["search"]> = []
    let dbTotal = 0
    try {
      const db = options.db ?? (await getSharedTranscriptDb())
      const blockFilter = block !== undefined && block.length > 0 ? { blockID: block } : {}
      dbTotal = db.countSearch(sessionID, query, blockFilter)
      if (offset < dbTotal) {
        dbHits = db.search(sessionID, query, {
          ...blockFilter,
          limit,
          offset,
          sort,
        })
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
      lines.push(`next: offset=${nextOffset.toString()} (${(offset + returned).toString()}/${total.toString()})`)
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
          bodyParts.push("", `next: offset=${nextOffset.toString()} (${(offset + slice.length).toString()}/${total.toString()})`)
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
        })
      },
    })
  })
  return registration
}
