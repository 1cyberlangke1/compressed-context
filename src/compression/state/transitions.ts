import { PENDING_TIMEOUT_MS, type Block, type State } from "./types.ts"

/** 输入：状态；输出：pending 转正后的新状态；预期：成功时清 lastError，保留下一层 phase。 */
export function commitPending(state: State): State {
  if (!state.pending) return state
  return {
    blocks: [...state.blocks, state.pending],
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
  const marked = state.pendingAt ?? now
  if (now - marked < PENDING_TIMEOUT_MS) {
    return state.pendingAt === undefined ? { ...state, pendingAt: marked } : state
  }
  const committed = commitPending(state)
  const next = {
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
  return next
}

/**
 * 输入：失败后的状态 + 错误。
 * 输出：清 pending，保留 phase 让下一次请求重试。
 * 预期：失败只记 lastError，不计数、不关闭自动压缩。
 */
export function retryPending(state: State, error: string): State {
  return {
    blocks: state.blocks,
    attempts: state.attempts + 1,
    lastError: error,
    ...(state.nudgeBaselineTokens === undefined ? {} : { nudgeBaselineTokens: state.nudgeBaselineTokens }),
    ...(state.nudgeAnchorTokens === undefined ? {} : { nudgeAnchorTokens: state.nudgeAnchorTokens }),
    ...(state.nudgeCount === undefined ? {} : { nudgeCount: state.nudgeCount }),
    ...(state.distillRounds === undefined ? {} : { distillRounds: state.distillRounds }),
    ...(state.phase === undefined ? {} : { phase: state.phase }),
  }
}

/**
 * 输入：状态；输出：清掉已排层级后的新状态。
 * 预期：摘要回到预算内时用——否则 phase 会每个 step 都触发一次压缩。
 */
export function clearPhase(state: State): State {
  return {
    blocks: state.blocks,
    attempts: state.attempts,
    ...(state.pending === undefined ? {} : { pending: state.pending }),
    ...(state.pendingAt === undefined ? {} : { pendingAt: state.pendingAt }),
    ...(state.lastError === undefined ? {} : { lastError: state.lastError }),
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
