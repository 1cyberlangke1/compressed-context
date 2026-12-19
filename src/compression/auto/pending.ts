import type { Plugin } from "@opencode/plugin"

import { isCompactionInFlight } from "../inflight.ts"
import { commitPending, expireStalePending, loadState, type State } from "../state.ts"
import { stateStore } from "../state-store.ts"

/**
 * 悬空 pending 的宽限期：interrupted 竞态后钩子的 save 可能比失败事件晚一点点到达，
 * 这里给落盘留一小段窗口，超过才把 pending 转正。远小于 PENDING_TIMEOUT_MS，
 * 让「打断后继续对话」几乎立刻恢复压缩能力。
 */
const ORPHAN_PENDING_GRACE_MS = 15_000

/**
 * 输入：插件上下文 + sessionID。
 * 输出：过期/悬空兜底后的最新状态。
 * 预期：两类 pending 兜底转正——超时（PENDING_TIMEOUT_MS）与非在途无错误的悬空 pending。
 */
export async function expireStalePendingStorage(ctx: Plugin.Context, sessionID: string): Promise<State> {
  const state = await loadState(ctx.storage, sessionID)
  const now = Date.now()
  const expired = expireStalePending(state, now)
  const orphan =
    expired.pending !== undefined &&
    expired.pendingAt !== undefined &&
    !isCompactionInFlight(sessionID) &&
    expired.lastError === undefined &&
    now - expired.pendingAt >= ORPHAN_PENDING_GRACE_MS
  if (!orphan && expired === state) return state
  await stateStore(ctx.storage).transact(sessionID, (current) => {
    const next = expireStalePending(current, now)
    if (
      next.pending !== undefined &&
      next.pendingAt !== undefined &&
      !isCompactionInFlight(sessionID) &&
      next.lastError === undefined &&
      now - next.pendingAt >= ORPHAN_PENDING_GRACE_MS
    ) {
      return { next: commitPending(next), result: undefined }
    }
    return { next, result: undefined }
  })
  return loadState(ctx.storage, sessionID)
}

/**
 * 输入：插件上下文 + sessionID + 捕获到的错误。
 * 输出：无。
 * 预期：只记录 lastError，不计数、不关闭自动压缩；写状态失败时忽略，避免掩盖原始错误。
 */
export async function recordCompressionFailure(
  ctx: Plugin.Context,
  sessionID: string,
  error: unknown,
): Promise<void> {
  try {
    // 压缩钩子自己会记录真实错误；它运行期间不要让等待超时之类的错误覆盖。
    if (isCompactionInFlight(sessionID)) return
    await stateStore(ctx.storage).transact(sessionID, (current) => ({
      next: { ...current, lastError: String(error), lastErrorAt: Date.now() },
      result: undefined,
    }))
  } catch {
    // best effort
  }
}
