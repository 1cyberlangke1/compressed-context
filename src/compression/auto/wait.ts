import type { Plugin } from "@opencode/plugin"

import { endCompactionRequest, isCompactionInFlight, tryBeginCompactionRequest } from "../inflight.ts"
import { parseState, rememberStateCache, stateKey } from "../state.ts"

/** 入队后等待压缩完成的最大时长；OpenCode 原生压缩在 step 循环里同步等，这里对齐该语义。 */
const COMPACTION_WAIT_MS = 5 * 60_000
/** pending 已生成后，等事件转正的额外窗口；事件丢失时不至于卡满 5 分钟。 */
const COMPACTION_COMMIT_WAIT_MS = 10_000
/** 等待轮询初始间隔与上限；早期快检，长等待轻度退避以减少无效存储读取。 */
const COMPACTION_POLL_INITIAL_MS = 150
const COMPACTION_POLL_MAX_MS = 400
/** 钩子从头到尾未接手时的放行判定时长。 */
const COMPACTION_HANDOFF_GRACE_MS = 600
/** in-flight 从运行转为结束后，等待迟到 saveState 的宽限期。 */
const COMPACTION_SETTLE_GRACE_MS = 1_000

/**
 * 输入：服务端上下文 + sessionID + 入队前的 state 快照。
 * 输出：无。
 * 预期：阻塞直到该次 compaction 落地——blocks 增多、lastError 出现或变化、或等待超时。
 *       超时不抛错，放行请求；失败由调用方的 catch 记进 lastError。
 */
export async function waitForCompaction(
  ctx: Plugin.Context,
  sessionID: string,
  before: { blocks: number; lastError: string | undefined },
): Promise<void> {
  const started = performance.now()
  const deadline = started + COMPACTION_WAIT_MS
  let pendingSince: number | undefined
  let sawInFlight = false
  let pollMs = COMPACTION_POLL_INITIAL_MS
  const readFreshState = async () => {
    const raw = await ctx.storage.get(stateKey(sessionID))
    const parsed = parseState(raw)
    rememberStateCache(ctx.storage, sessionID, parsed)
    return parsed
  }
  while (performance.now() < deadline) {
    const state = await readFreshState()
    const settled = state.blocks.length > before.blocks
    const failed = state.lastError !== undefined && state.lastError !== before.lastError
    if (settled || failed) {
      // 钩子的 finally 可能还没清 in-flight；等它清掉再放行。
      while (isCompactionInFlight(sessionID) && performance.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, COMPACTION_POLL_INITIAL_MS))
      }
      return
    }
    if (isCompactionInFlight(sessionID)) {
      sawInFlight = true
    } else if (sawInFlight) {
      // 钩子已退出但状态尚未变化：等待短宽限期让迟到的 saveState 落地，再重读一次后放行。
      await new Promise((resolve) => setTimeout(resolve, COMPACTION_SETTLE_GRACE_MS))
      await readFreshState()
      return
    } else if (performance.now() - started > COMPACTION_HANDOFF_GRACE_MS) {
      // 钩子从头到尾没接手（宿主拒绝空压缩、别的实例已处理）：立刻放行，
      // 否则会占着发起权、并把该会话的事件队列串行阻塞 5 分钟。
      return
    }
    if (state.pending !== undefined) {
      pendingSince ??= performance.now()
      if (performance.now() - pendingSince > COMPACTION_COMMIT_WAIT_MS) return
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs))
    if (sawInFlight) pollMs = Math.min(COMPACTION_POLL_MAX_MS, pollMs + 50)
  }
}

/**
 * 输入：服务端上下文 + sessionID + 可选压缩前快照。
 * 输出：是否真的发起了 compaction。
 * 预期：抢到发起权才入队；只有 `session.compact` 抛错时才立刻释放发起权。
 *       入队成功后保留 requested 直到 compaction 钩子接手（acquireCompactionLock）
 *       或宿主派发 ended/failed/deleted 事件（或 TTL 兜底），避免钩子启动前用户再发消息
 *       重复触发第二次空压缩。
 */
export async function requestCompaction(
  ctx: Plugin.Context,
  sessionID: string,
  before?: { blocks: number; lastError: string | undefined },
): Promise<boolean> {
  if (!tryBeginCompactionRequest(sessionID)) return false
  try {
    await ctx.session.compact({ sessionID })
  } catch (error) {
    endCompactionRequest(sessionID)
    throw error
  }
  if (before !== undefined) await waitForCompaction(ctx, sessionID, before)
  return true
}
