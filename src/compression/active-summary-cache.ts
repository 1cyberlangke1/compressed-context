import { renderAll, type RenderOptions } from "./render.ts"
import { sourceIdsOf, type State } from "./state.ts"

interface Entry {
  readonly revision: string
  readonly text: string
}

const LIMIT = 32
const cache = new Map<string, Entry>()

/** 输入：状态 + 渲染选项；输出：只由块身份决定的轻量 revision 指纹，避免全量 JSON.stringify 分配。 */
function revisionOf(state: Pick<State, "blocks" | "pending">, options: RenderOptions): string {
  let out = `${options.showTimeline ? "1" : "0"}${options.showBlockTokens ? "1" : "0"}|${state.pending?.id ?? ""}|`
  for (const block of state.blocks) {
    out += `${block.id}:${block.tier.toString()}:${block.order.toString()}:${block.at.toString()}:${sourceIdsOf(block).join(",")};`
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

