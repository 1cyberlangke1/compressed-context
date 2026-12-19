import { renderAll, type RenderOptions } from "./render.ts"
import { sourceIdsOf, type Block, type State } from "./state.ts"
import { summaryBody, summaryTitle } from "./summary.ts"

interface Entry {
  readonly revision: string
  readonly text: string
}

const LIMIT = 32
const cache = new Map<string, Entry>()

/** 输入：任意字符串；输出：32 位 FNV-1a 十六进制指纹，用于检测同 id 块正文变更。 */
function hashText(text: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16)
}

/** 输入：单个块；输出：涵盖身份、拓扑与正文指纹的轻量签名。 */
function blockFingerprint(block: Block): string {
  const contentHash = hashText(`${summaryTitle(block.summary)}\u0000${summaryBody(block.summary)}`)
  return `${block.id}:${block.tier.toString()}:${block.height.toString()}:${block.order.toString()}:${block.at.toString()}:${block.summaryTokens.toString()}:${sourceIdsOf(block).join(",")}:${contentHash}`
}

/** 输入：状态 + 渲染选项；输出：覆盖 blocks 与 pending 身份及正文的轻量 revision 指纹。 */
function revisionOf(state: Pick<State, "blocks" | "pending">, options: RenderOptions): string {
  const pendingPart = state.pending === undefined ? "" : blockFingerprint(state.pending)
  let out = `${options.showTimeline ? "1" : "0"}${options.showBlockTokens ? "1" : "0"}|${pendingPart}|`
  for (const block of state.blocks) {
    out += `${blockFingerprint(block)};`
  }
  return out
}

/** 输入：sessionID + 链（块与未提交块）+ 渲染选项；输出：活跃摘要文本。 */
export function renderActiveSummary(
  sessionID: string,
  state: Pick<State, "blocks" | "pending">,
  options: RenderOptions,
): string {
  const revision = revisionOf(state, options)
  const hit = cache.get(sessionID)
  if (hit?.revision === revision) return hit.text
  const text = renderAll(state.blocks, state.pending, options)
  cache.delete(sessionID)
  cache.set(sessionID, { revision, text })
  while (cache.size > LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
  return text
}

/** 输入：sessionID；输出：无；预期：会话删除时丢掉活跃摘要缓存。 */
export function clearActiveSummary(sessionID: string): void {
  cache.delete(sessionID)
}

