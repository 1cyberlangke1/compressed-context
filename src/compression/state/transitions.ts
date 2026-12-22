import { PENDING_TIMEOUT_MS, sourceIdsOf, type Block, type BlockCorrection, type State } from "./types.ts"

/** 同一合并阶段连续失败允许的最大重试次数；达到上限后自动清掉 phase 刹车，避免无限重试。 */
export const MAX_RETRY_ATTEMPTS = 3

/** 输入：已落盘块 + 可选待合入纠错；输出：把有效纠错覆写进块链后的新列表（供状态转正复用）。 */
function overlayCorrections(
  blocks: readonly Block[],
  corrections?: readonly BlockCorrection[],
): readonly Block[] {
  if (corrections === undefined || corrections.length === 0) return blocks
  const blockById = new Map<string, Block>()
  const consumed = new Set<string>()
  for (const block of blocks) {
    blockById.set(block.id, block)
    for (const sourceId of sourceIdsOf(block)) consumed.add(sourceId)
  }
  const byId = new Map<string, BlockCorrection>()
  for (const item of corrections) {
    const target = blockById.get(item.blockID)
    if (target === undefined || consumed.has(target.id) || target.at !== item.baseAt) continue
    byId.set(item.blockID, item)
  }
  if (byId.size === 0) return blocks
  return blocks.map((block) => {
    const correction = byId.get(block.id)
    if (correction === undefined) return block
    return { ...block, summary: correction.summary, summaryTokens: correction.summaryTokens }
  })
}

/** 输入：状态；输出：需要跨失败/断点落盘保留的 pendingCorrections 片段。 */
export function carryPendingCorrections(state: State): Partial<State> {
  return state.pendingCorrections === undefined || state.pendingCorrections.length === 0
    ? {}
    : { pendingCorrections: state.pendingCorrections }
}

/** 输入：已有块列表 + 新块；输出：按 id 去重后的块列表（同 id 原地替换，避免异常竞态产生重复块）。 */
export function appendBlockUnique(blocks: readonly Block[], next: Block): readonly Block[] {
  const index = blocks.findIndex((block) => block.id === next.id)
  if (index < 0) return [...blocks, next]
  return blocks.map((block, current) => (current === index ? next : block))
}

export function carryCounters(state: State): Partial<State> {
  return {
    ...(state.nudgeBaselineTokens === undefined ? {} : { nudgeBaselineTokens: state.nudgeBaselineTokens }),
    ...(state.nudgeAnchorTokens === undefined ? {} : { nudgeAnchorTokens: state.nudgeAnchorTokens }),
    ...(state.nudgeCount === undefined ? {} : { nudgeCount: state.nudgeCount }),
    ...(state.distillRounds === undefined ? {} : { distillRounds: state.distillRounds }),
  }
}

/** 输入：状态；输出：pending 转正后的新状态；预期：成功时将 pendingCorrections 真正合入 blocks 并清除，清 lastError 与 attempts，保留下一层 phase。 */
export function commitPending(state: State): State {
  if (!state.pending) return state
  const overlaid = overlayCorrections(state.blocks, state.pendingCorrections)
  return {
    blocks: appendBlockUnique(overlaid, state.pending),
    attempts: 0,
    ...carryCounters(state),
    ...(state.phase === undefined ? {} : { phase: state.phase }),
  }
}

/** 输入：状态；输出：仅将 pendingCorrections 正式合入 blocks 并清除后的新状态（用于纯纠错压缩确认落盘）。 */
export function commitPendingCorrections(state: State): State {
  if (state.pendingCorrections === undefined || state.pendingCorrections.length === 0) return state
  const overlaid = overlayCorrections(state.blocks, state.pendingCorrections)
  return {
    blocks: overlaid,
    attempts: 0,
    ...carryCounters(state),
    ...(state.phase === undefined ? {} : { phase: state.phase }),
  }
}

/** 输入：状态 + 错误；输出：丢弃 pending 后的新状态；预期：失败时清 pending/phase，但完整保留 pendingCorrections。 */
export function dropPending(state: State, error: string): State {
  return {
    blocks: state.blocks,
    attempts: state.attempts + 1,
    lastError: error,
    lastErrorAt: Date.now(),
    ...carryCounters(state),
    ...carryPendingCorrections(state),
  }
}

/**
 * 输入：状态 + 当前时间。
 * 输出：pending 超过 PENDING_TIMEOUT_MS 时强制转正；否则原样返回（含 pendingAt 首次标记）。
 * 预期：事件丢失时 pending 会永久卡住自动压缩（blockedByState 挡住一切），
 *       这里按时间兜底：宁可摘要重复展示一次，也不让会话卡死。
 */
export function expireStalePending(state: State, now: number): State {
  if (state.pending === undefined || !Number.isFinite(now)) return state
  const validMarked =
    state.pendingAt !== undefined && Number.isFinite(state.pendingAt) ? state.pendingAt : undefined
  const marked = validMarked ?? now
  const elapsed = now - marked
  if (elapsed < 0) return { ...state, pendingAt: now }
  if (elapsed < PENDING_TIMEOUT_MS) {
    return validMarked === undefined ? { ...state, pendingAt: marked } : state
  }
  return commitPending(state)
}

/**
 * 输入：失败后的状态 + 错误。
 * 输出：清 pending，递增 attempts；未达上限时保留 phase，达到 MAX_RETRY_ATTEMPTS 自动清掉 phase 刹车。
 * 预期：防止网络长期故障或模型持续抽风时陷入无限重试死循环。
 */
export function retryPending(state: State, error: string): State {
  const attempts = state.attempts + 1
  return {
    blocks: state.blocks,
    attempts,
    lastError: error,
    lastErrorAt: Date.now(),
    ...carryCounters(state),
    ...carryPendingCorrections(state),
    ...(attempts < MAX_RETRY_ATTEMPTS && state.phase !== undefined ? { phase: state.phase } : {}),
  }
}

/**
 * 输入：状态；输出：清掉已排层级后的新状态。
 * 预期：摘要回到预算内或压不下去时用——否则 phase 会每个 step 都触发一次压缩。
 */
export function clearPhase(state: State): State {
  if (state.phase === undefined) return state
  const next = { ...state }
  delete (next as { phase?: State["phase"] }).phase
  return next
}

/** 输入：状态 + 新块；输出：挂上 pending 的新状态。 */
export function withPending(state: State, block: Block): State {
  return { ...state, pending: block }
}
