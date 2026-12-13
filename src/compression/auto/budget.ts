import type { Plugin } from "@opencode/plugin"

import { resolveSummaryLimits, type resolveForModel } from "../../shared/settings.ts"
import {
  DEFAULT_BUCKET_COEFS,
  priceText,
  type BucketCoefs,
} from "../../shared/tokens.ts"
import { renderActiveSummary } from "../active-summary-cache.ts"
import { pickMergeGroup } from "../distill.ts"
import { activeBlocks } from "../render.ts"
import { clearPhase, PENDING_TIMEOUT_MS, type State } from "../state.ts"
import { stateStore } from "../state-store.ts"

/** 窗口小于这个值时不判摘要预算：`physical = window - reserve` 会退化成 0/1，压不进去也判不准。 */
const MIN_SUMMARY_WINDOW_TOKENS = 10_000

/**
 * 输入：会话状态。
 * 输出：本轮是否必须跳过。
 * 预期：只有「已经有一刀在路上」才跳过。失败次数不关闭自动压缩——和 OpenCode 自身一致，
 *       下一次请求用量仍在阈值上就自然再触发一次。
 */
export function blockedByState(state: State): boolean {
  if (state.pending !== undefined) {
    const marked = state.pendingAt
    return marked === undefined || Date.now() - marked < PENDING_TIMEOUT_MS
  }
  return false
}

/**
 * 输入：sessionID + 会话状态 + 合并后的设置 + 生效窗口 + 桶系数。
 * 输出：摘要链是否超过 token 预算。
 * 预期：窗口未知或过小时无法比较，直接返回 false；摘要文本走 `renderActiveSummary` 缓存，
 *       与下发给模型的活跃摘要同源同渲染、零重复渲染。
 */
export function summaryOverBudget(
  sessionID: string,
  state: State,
  settings: ReturnType<typeof resolveForModel>,
  windowTokens: number | undefined,
  coefs: BucketCoefs = DEFAULT_BUCKET_COEFS,
): boolean {
  if (windowTokens === undefined) return false
  const limits = resolveSummaryLimits(settings, windowTokens)
  // 窗口本身小于预留区时预算没有意义（budget 会退化成 1），继续入队只会每轮白压 8 刀。
  if (windowTokens <= MIN_SUMMARY_WINDOW_TOKENS) return false
  const summary = renderActiveSummary(sessionID, state, {
    showTimeline: settings.showTimeline,
    showBlockTokens: settings.showBlockTokens,
  })
  return priceText(summary, coefs) > limits.budgetTokens
}

/**
 * 输入：状态 + 保留区设置。
 * 输出：是否还有可合并的块。
 * 预期：判定必须与 distillOnce 选组逻辑同源（pickMergeGroup）。
 */
export function mergePossible(state: State, recentT1Blocks: number): boolean {
  return pickMergeGroup(activeBlocks(state.blocks, state.pending), recentT1Blocks) !== undefined
}

/**
 * 输入：插件上下文 + sessionID。
 * 输出：phase 为空时补上「下一层 = 2」；已有 pending 或已有 phase 时不动。
 */
export async function armMergePhase(ctx: Plugin.Context, sessionID: string): Promise<void> {
  await stateStore(ctx.storage).transact(sessionID, (current) =>
    current.phase !== undefined || current.pending !== undefined
      ? { result: undefined }
      : { next: { ...current, phase: 2 }, result: undefined },
  )
}

/**
 * 输入：插件上下文 + sessionID + 状态 + 设置 + 窗口 + 系数。
 * 输出：无。
 * 预期：摘要回到预算内时清掉残留的 phase，避免每个请求都入队一次压缩。
 */
export async function clearStalePhaseIfWithinBudget(
  ctx: Plugin.Context,
  sessionID: string,
  state: State,
  settings: ReturnType<typeof resolveForModel>,
  windowTokens: number | undefined,
  coefs: BucketCoefs,
): Promise<void> {
  if (summaryOverBudget(sessionID, state, settings, windowTokens, coefs)) return
  await stateStore(ctx.storage).transact(sessionID, (current) => {
    if (current.phase === undefined) return { result: undefined }
    return { next: clearPhase(current), result: undefined }
  })
}
