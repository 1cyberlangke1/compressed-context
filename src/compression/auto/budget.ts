import type { Plugin } from "@opencode/plugin"

import { resolveSummaryLimits, type resolveForModel } from "../../shared/settings.ts"
import { priceText } from "../../shared/tokens.ts"
import { renderActiveSummary } from "../active-summary-cache.ts"
import { applyPendingCorrections } from "../block-correction.ts"
import { pickMergeGroup } from "../distill.ts"
import { activeBlocks } from "../render.ts"
import { hasActivePending } from "../nudge.ts"
import { clearPhase, type State } from "../state.ts"
import { MAX_RETRY_ATTEMPTS } from "../state/transitions.ts"
import { stateStore } from "../state-store.ts"

/** 窗口小于这个值时不判摘要预算：`physical = window - reserve` 会退化成 0/1，压不进去也判不准。 */
const MIN_SUMMARY_WINDOW_TOKENS = 10_000

/**
 * 输入：会话状态。
 * 输出：本轮是否必须跳过。
 * 预期：只有「已经有一刀在路上」才跳过。失败次数不关闭自动压缩——和 OpenCode 自身一致，
 *       下一次请求用量仍在阈值上就自然再触发一次。
 */
/** 连续失败达到 MAX_RETRY_ATTEMPTS 后的基础冷却时间（30 秒），按 2^k 指数退避，封顶 5 分钟。 */
export const FAILURE_BASE_COOLDOWN_MS = 30_000
export const FAILURE_MAX_COOLDOWN_MS = 5 * 60_000

/** 输入：连续失败次数；输出：熔断冷却毫秒数（未达上限返回 0）。 */
export function failureCooldownMs(attempts: number): number {
  if (!Number.isFinite(attempts) || attempts < MAX_RETRY_ATTEMPTS) return 0
  const exponent = Math.min(8, attempts - MAX_RETRY_ATTEMPTS)
  return Math.min(FAILURE_MAX_COOLDOWN_MS, FAILURE_BASE_COOLDOWN_MS * 2 ** exponent)
}

export function blockedByState(state: State, now = Date.now()): boolean {
  if (hasActivePending(state, now)) return true
  const cooldown = failureCooldownMs(state.attempts)
  if (cooldown > 0 && state.lastErrorAt !== undefined) {
    const errorElapsed = now - state.lastErrorAt
    if (errorElapsed >= 0 && errorElapsed < cooldown) return true
  }
  return false
}

/**
 * 输入：sessionID + 会话状态 + 合并后的设置 + 生效窗口。
 * 输出：摘要链是否超过 token 预算。
 * 预期：窗口未知或过小时无法比较，直接返回 false；摘要文本走 `renderActiveSummary` 缓存，
 *       与下发给模型的活跃摘要同源同渲染、零重复渲染。
 */
export function summaryOverBudget(
  sessionID: string,
  state: State,
  settings: ReturnType<typeof resolveForModel>,
  windowTokens: number | undefined,
): boolean {
  if (windowTokens === undefined) return false
  const limits = resolveSummaryLimits(settings, windowTokens)
  // 窗口本身小于预留区时预算没有意义（budget 会退化成 1），继续入队只会每轮白压 8 刀。
  if (windowTokens <= MIN_SUMMARY_WINDOW_TOKENS) return false
  const effectiveBlocks = applyPendingCorrections(state.blocks, state.pendingCorrections).blocks
  const effectiveState =
    state.pending === undefined ? { blocks: effectiveBlocks } : { blocks: effectiveBlocks, pending: state.pending }
  const summary = renderActiveSummary(sessionID, effectiveState, {
    showTimeline: settings.showTimeline,
    showBlockTokens: settings.showBlockTokens,
  })
  return priceText(summary) > limits.budgetTokens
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
 * 输入：插件上下文 + sessionID + 状态 + 设置 + 窗口。
 * 输出：无。
 * 预期：摘要回到预算内时清掉残留的 phase，避免每个请求都入队一次压缩。
 */
export async function clearStalePhaseIfWithinBudget(
  ctx: Plugin.Context,
  sessionID: string,
  state: State,
  settings: ReturnType<typeof resolveForModel>,
  windowTokens: number | undefined,
): Promise<void> {
  // 窗口未知或过小时无法判断摘要是否在预算内，不得误清活跃的 merge phase。
  if (windowTokens === undefined || windowTokens <= MIN_SUMMARY_WINDOW_TOKENS) return
  if (summaryOverBudget(sessionID, state, settings, windowTokens)) return
  await stateStore(ctx.storage).transact(sessionID, (current) => {
    if (current.phase === undefined) return { result: undefined }
    return { next: clearPhase(current), result: undefined }
  })
}
