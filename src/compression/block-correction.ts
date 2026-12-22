import type { Plugin } from "@opencode/plugin"

import { CORRECTION_HEADER } from "../shared/parts.ts"
import { sendSyntheticPrompt } from "../shared/synthetic.ts"
import { blockMarker, renderSummary } from "./render.ts"
import { isCorrectionMessage, messageText, type MessageLike } from "./select.ts"
import { loadState, sourceIdsOf, type Block, type BlockCorrection, type State } from "./state.ts"

/**
 * 输入：已落盘块列表 + 可选待合入纠错列表。
 * 输出：仍然有效（目标块存在、baseAt 匹配、未被已落盘块合并）且按块顺序排好的去重纠错列表。
 * 预期：同块多条纠错以最后一条为准；按 order/at/id 排序保证尾部宣告字节级稳定。
 */
export function activeCorrections(
  blocks: readonly Block[],
  corrections?: readonly BlockCorrection[],
): readonly BlockCorrection[] {
  if (corrections === undefined || corrections.length === 0) return []
  const byId = new Map<string, Block>()
  const consumed = new Set<string>()
  for (const block of blocks) {
    byId.set(block.id, block)
    for (const sourceId of sourceIdsOf(block)) consumed.add(sourceId)
  }
  const latest = new Map<string, BlockCorrection>()
  for (const correction of corrections) {
    const target = byId.get(correction.blockID)
    if (target === undefined) continue
    if (consumed.has(target.id)) continue
    if (target.at !== correction.baseAt) continue
    latest.set(correction.blockID, correction)
  }
  return [...latest.values()].sort((left, right) => {
    const a = byId.get(left.blockID)
    const b = byId.get(right.blockID)
    if (a === undefined || b === undefined) return left.blockID.localeCompare(right.blockID)
    return a.order - b.order || a.at - b.at || a.id.localeCompare(b.id)
  })
}

/**
 * 输入：已落盘块列表 + 可选待合入纠错列表。
 * 输出：把有效纠错叠加到对应块后的新块列表，以及实际被覆盖的块 id 列表。
 * 预期：纯函数不修改入参；没有有效纠错时原样返回 blocks，零额外分配。
 */
export function applyPendingCorrections(
  blocks: readonly Block[],
  corrections?: readonly BlockCorrection[],
): { readonly blocks: readonly Block[]; readonly appliedIds: readonly string[] } {
  const valid = activeCorrections(blocks, corrections)
  if (valid.length === 0) return { blocks, appliedIds: [] }
  const byId = new Map(valid.map((item) => [item.blockID, item]))
  const appliedIds: string[] = []
  const next = blocks.map((block) => {
    const correction = byId.get(block.id)
    if (correction?.baseAt !== block.at) return block
    appliedIds.push(block.id)
    return {
      ...block,
      summary: correction.summary,
      summaryTokens: correction.summaryTokens,
    }
  })
  return { blocks: next, appliedIds }
}

/**
 * 输入：已落盘块列表 + 可选待合入纠错列表。
 * 输出：要追加在请求尾部的确定性纠错宣告文本；没有有效纠错时 undefined。
 * 预期：只附加在消息流尾部，不修改历史 checkpoint，保护前缀 KV-Cache 100% 命中。
 */
export function buildCorrectionNotice(
  blocks: readonly Block[],
  corrections?: readonly BlockCorrection[],
): string | undefined {
  const valid = activeCorrections(blocks, corrections)
  if (valid.length === 0) return undefined
  const sections = valid.map((correction) => {
    const body = renderSummary(correction.summary)
    return `#${correction.blockID} (corrected):\n${body}`
  })
  return [
    `${CORRECTION_HEADER} Treat these updated contents as superseding the prior checkpoint text until the next compaction folds them in:`,
    "",
    sections.join("\n\n"),
  ].join("\n")
}

/** 从渲染后的 checkpoint 摘要中提取指定块 ID 的精确正文（不含块头），未找到时 undefined。 */
function extractBlockBody(summary: string, blockId: string): string | undefined {
  const marker = blockMarker(blockId)
  const start = summary.indexOf(marker)
  if (start < 0) return undefined
  const bodyStart = summary.indexOf("\n\n", start + marker.length)
  if (bodyStart < 0) return undefined
  const contentStart = bodyStart + 2
  const rest = summary.slice(contentStart)
  const nextMatch = /\n\n\[Compressed conversation section #b\d+[^\n]*\]/.exec(rest)
  return nextMatch === null ? rest : rest.slice(0, nextMatch.index)
}

/**
 * 输入：最新 completed compaction 的摘要文本 + 当前块列表 + 待合入纠错列表。
 * 输出：所有有效纠错是否都已精确落入最新 checkpoint 对应块正文（无有效纠错时返回 false）。
 * 预期：用于无新 pending 块的「纯纠错压缩」对账，精确比对块正文，避免删除尾部内容时被旧摘要子串误判命中。
 */
export function allCorrectionsPresentInSummary(
  summary: string,
  blocks: readonly Block[],
  corrections?: readonly BlockCorrection[],
): boolean {
  const valid = activeCorrections(blocks, corrections)
  if (valid.length === 0) return false
  return valid.every((correction) => extractBlockBody(summary, correction.blockID) === renderSummary(correction.summary))
}

/** 输入：状态 + 新的纠错列表；输出：设置或清空 pendingCorrections 后的新状态。 */
export function withPendingCorrections(
  state: State,
  corrections: readonly BlockCorrection[],
): State {
  if (corrections.length === 0) {
    if (state.pendingCorrections === undefined) return state
    const next: State = { ...state }
    delete (next as { pendingCorrections?: State["pendingCorrections"] }).pendingCorrections
    return next
  }
  return { ...state, pendingCorrections: corrections }
}

/** 输入：消息列表 + 纠错文本；输出：最近一条纠错消息是否与目标文本完全一致。 */
function alreadyContainsCorrection(messages: readonly MessageLike[], notice: string): boolean {
  const expected = notice.trim()
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === undefined) continue
    if (!isCorrectionMessage(message)) continue
    return messageText(message).trim() === expected
  }
  return false
}

/**
 * 输入：服务端上下文 + sessionID + 可追加消息列表 + 可选子代理标记。
 * 输出：本次实际追加的纠错文本；没有有效纠错或已幂等跳过时 undefined。
 * 预期：仅在消息尾部 push 一条 user 文本消息，绝不改写历史前缀，且 best-effort 不阻断对话。
 */
export async function injectPendingCorrections(input: {
  readonly ctx: Plugin.Context
  readonly sessionID: string
  readonly messages: MessageLike[]
  readonly isSubagent?: boolean
}): Promise<string | undefined> {
  try {
    if (input.isSubagent === true) return undefined
    const state = await loadState(input.ctx.storage, input.sessionID)
    const notice = buildCorrectionNotice(state.blocks, state.pendingCorrections)
    if (notice === undefined) return undefined
    if (alreadyContainsCorrection(input.messages, notice)) return undefined
    input.messages.push({
      role: "user",
      content: [{ type: "text", text: notice }],
    })
    // 统一经由 sendSyntheticPrompt 持久化为 synthetic 消息：
    // 一方面让用户在消息流里直接看到发给模型的原始提示词，另一方面固定其历史位置避免下轮前缀缓存断裂。
    try {
      await sendSyntheticPrompt(input.ctx, {
        sessionID: input.sessionID,
        text: notice,
      })
    } catch {
      // best effort
    }
    return notice
  } catch {
    return undefined
  }
}
