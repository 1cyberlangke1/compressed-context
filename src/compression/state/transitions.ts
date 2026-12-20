import { PENDING_TIMEOUT_MS, type Block, type State } from "./types.ts"

/** 同一合并阶段连续失败允许的最大重试次数；达到上限后自动清掉 phase 刹车，避免无限重试。 */
export const MAX_RETRY_ATTEMPTS = 3

/** 输入：已有块列表 + 新块；输出：按 id 去重后的块列表（同 id 原地替换，避免异常竞态产生重复块）。 */
export function appendBlockUnique(blocks: readonly Block[], next: Block): readonly Block[] {
  const index = blocks.findIndex((block) => block.id === next.id)
  if (index < 0) return [...blocks, next]
  return blocks.map((block, current) => (current === index ? next : block))
}

/** 输入：状态；输出：pending 转正后的新状态；预期：成功时清 lastError 与 attempts，保留下一层 phase。 */
export function commitPending(state: State): State {
  if (!state.pending) return state
  return {
    blocks: appendBlockUnique(state.blocks, state.pending),
    attempts: 0,
    ...(state.nudgeBaselineTokens === undefined ? {} : { nudgeBaselineTokens: state.nudgeBaselineTokens }),
    ...(state.nudgeAnchorTokens === undefined ? {} : { nudgeAnchorTokens: state.nudgeAnchorTokens }),
    ...(state.nudgeCount === undefined ? {} : { nudgeCount: state.nudgeCount }),
    ...(state.distillRounds === undefined ? {} : { distillRounds: state.distillRounds }),
    ...(state.phase === undefined ? {} : { phase: state.phase }),
  }
}

/** 输入：状态 + 错误；输出：丢弃 pending 后的新状态；预期：失败时清 pending/phase。 */
export function dropPending(state: State, error: string): State {
  return {
    blocks: state.blocks,
    attempts: state.attempts + 1,
    lastError: error,
    lastErrorAt: Date.now(),
    ...(state.nudgeBaselineTokens === undefined ? {} : { nudgeBaselineTokens: state.nudgeBaselineTokens }),
    ...(state.nudgeAnchorTokens === undefined ? {} : { nudgeAnchorTokens: state.nudgeAnchorTokens }),
    ...(state.nudgeCount === undefined ? {} : { nudgeCount: state.nudgeCount }),
    ...(state.distillRounds === undefined ? {} : { distillRounds: state.distillRounds }),
  }
}

/**
 * 输入：状态 + 当前时间。
 * 输出：pending 超过 PENDING_TIMEOUT_MS 时强制转正；否则原样返回（含 pendingAt 首次标记）。
 * 预期：事件丢失时 pending 会永久卡住自动压缩（blockedByState 挡住一切），
 *       这里按时间兜底：宁可摘要重复展示一次，也不让会话卡死。
 */
export function expireStalePending(state: State, now: number): State {
  if (state.pending === undefined) return state
  if (!Number.isFinite(now)) return state
  const rawMarked = state.pendingAt
  const validMarked = rawMarked !== undefined && Number.isFinite(rawMarked) ? rawMarked : undefined
  const marked = validMarked ?? now
  const elapsed = now - marked
  if (elapsed >= 0 && elapsed < PENDING_TIMEOUT_MS) {
    return validMarked === undefined ? { ...state, pendingAt: marked } : state
  }
  const committed = commitPending(state)
  return {
    blocks: committed.blocks,
    attempts: committed.attempts,
    ...(committed.phase === undefined ? {} : { phase: committed.phase }),
    ...(committed.nudgeBaselineTokens === undefined
      ? {}
      : { nudgeBaselineTokens: committed.nudgeBaselineTokens }),
    ...(committed.nudgeAnchorTokens === undefined
      ? {}
      : { nudgeAnchorTokens: committed.nudgeAnchorTokens }),
    ...(committed.nudgeCount === undefined ? {} : { nudgeCount: committed.nudgeCount }),
    ...(committed.distillRounds === undefined ? {} : { distillRounds: committed.distillRounds }),
  }
}

/**
 * 输入：失败后的状态 + 错误。
 * 输出：清 pending，递增 attempts；未达上限时保留 phase，达到 MAX_RETRY_ATTEMPTS 自动清掉 phase 刹车。
 * 预期：防止网络长期故障或模型持续抽风时陷入无限重试死循环。
 */
export function retryPending(state: State, error: string): State {
  const attempts = state.attempts + 1
  const exhausted = attempts >= MAX_RETRY_ATTEMPTS
  return {
    blocks: state.blocks,
    attempts,
    lastError: error,
    lastErrorAt: Date.now(),
    ...(state.nudgeBaselineTokens === undefined ? {} : { nudgeBaselineTokens: state.nudgeBaselineTokens }),
    ...(state.nudgeAnchorTokens === undefined ? {} : { nudgeAnchorTokens: state.nudgeAnchorTokens }),
    ...(state.nudgeCount === undefined ? {} : { nudgeCount: state.nudgeCount }),
    ...(state.distillRounds === undefined ? {} : { distillRounds: state.distillRounds }),
    ...(!exhausted && state.phase !== undefined ? { phase: state.phase } : {}),
  }
}

/**
 * 输入：状态；输出：清掉已排层级后的新状态。
 * 预期：摘要回到预算内或压不下去时用——否则 phase 会每个 step 都触发一次压缩。
 */
export function clearPhase(state: State): State {
  return {
    blocks: state.blocks,
    attempts: state.attempts,
    ...(state.pending === undefined ? {} : { pending: state.pending }),
    ...(state.pendingAt === undefined ? {} : { pendingAt: state.pendingAt }),
    ...(state.lastError === undefined ? {} : { lastError: state.lastError }),
    ...(state.lastErrorAt === undefined ? {} : { lastErrorAt: state.lastErrorAt }),
    ...(state.nudgeBaselineTokens === undefined ? {} : { nudgeBaselineTokens: state.nudgeBaselineTokens }),
    ...(state.nudgeAnchorTokens === undefined ? {} : { nudgeAnchorTokens: state.nudgeAnchorTokens }),
    ...(state.nudgeCount === undefined ? {} : { nudgeCount: state.nudgeCount }),
    ...(state.distillRounds === undefined ? {} : { distillRounds: state.distillRounds }),
  }
}

/** 输入：状态 + 新块；输出：挂上 pending 的新状态。 */
export function withPending(state: State, block: Block): State {
  return { ...state, pending: block }
}
