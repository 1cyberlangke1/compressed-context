/**
 * `search_context` 摘要树渲染、消息格式化与无损字符分页交付工具。
 */

import { countText } from "../shared/tokens.ts"
import { sourceIdsOf, type Block, type State } from "./state.ts"
import { createTempFileStore } from "./temp-files.ts"
import type { StoredMessage } from "./transcript-store.ts"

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
    cursor = next
    chain.push(cursor)
  }
  const folded = chain.length >= 3
  if (folded) {
    for (let i = 1; i < chain.length; i += 1) {
      const item = chain[i]
      if (item !== undefined) visited.add(item.id)
    }
  }
  const headPath = folded ? `${path}-${chain.length.toString()}` : path
  const headBlock = folded ? cursor : block
  const tokens = folded ? chain.reduce((sum, item) => sum + item.summaryTokens, 0) : block.summaryTokens
  const title = summaryTitleOf(folded ? chain : [block])
  const lines: TreeLine[] = [{ path: headPath, block: headBlock, tokens, title }]
  childrenOf(headBlock, all).forEach((child, index) => {
    lines.push(...subtreeLines(child, `${headPath}.${(index + 1).toString()}`, all, visited))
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
export function formatStoredMessages(blockID: string, messages: readonly StoredMessage[], offset: number): string {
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

/** 无损分页输出元数据（供 search_context 工具与渲染器共享）。 */
export interface PaginatedOutput {
  readonly path?: string
  readonly tokens?: number
  readonly matches?: number
  readonly total?: number
  readonly nextOffset?: number
  readonly nextCharOffset?: number
}

/** 按字符窗口无损分页（绝不硬截断，允许模型通过 charOffset 读完 100% 内容）。 */
export async function deliverPaginatedText(params: {
  readonly body: string
  readonly header?: string
  readonly sessionID: string
  readonly tag: string
  readonly inlineMax: number
  readonly tempCap: number
  readonly charOffset: number
  readonly explicitCharOffset: boolean
  readonly showTokens: boolean
  readonly extraOutput?: Pick<PaginatedOutput, "matches" | "total" | "nextOffset">
}): Promise<{
  readonly output: PaginatedOutput
  readonly content: string
}> {
  const { body, header, sessionID, tag, tempCap, charOffset, explicitCharOffset, showTokens, extraOutput } = params
  const safeInlineMax = Number.isFinite(params.inlineMax) ? Math.max(2, Math.floor(params.inlineMax)) : 12_000
  const safeCharOffset = Number.isFinite(charOffset) ? Math.floor(charOffset) : 0
  const tokens = showTokens ? countText(body) : undefined

  // 显式传了 charOffset，或内容超 inlineMax 时：
  // 1) 未显式传 charOffset 且超出 inlineMax → 先写完整临时文件并同时给出第一页无损窗口，
  //    模型既可以用 read 读完整文件，也可以直接传 charOffset 翻下一页！
  if (explicitCharOffset || body.length > safeInlineMax) {
    const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff
    const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff
    let safeStart = Math.max(0, Math.min(safeCharOffset, body.length))
    if (
      safeStart > 0 &&
      safeStart < body.length &&
      isLowSurrogate(body.charCodeAt(safeStart)) &&
      isHighSurrogate(body.charCodeAt(safeStart - 1))
    ) {
      safeStart += 1
    }
    let sliceEnd = Math.min(body.length, safeStart + safeInlineMax)
    if (
      sliceEnd > safeStart &&
      sliceEnd < body.length &&
      isHighSurrogate(body.charCodeAt(sliceEnd - 1)) &&
      isLowSurrogate(body.charCodeAt(sliceEnd))
    ) {
      sliceEnd -= 1
    }
    const slice = body.slice(safeStart, sliceEnd)
    const nextCharOffset = sliceEnd > safeStart && sliceEnd < body.length ? sliceEnd : undefined

    let tempPath: string | undefined
    if (!explicitCharOffset && body.length > safeInlineMax) {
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
