import type { Plugin } from "@opencode/plugin"

import { allCorrectionsPresentInSummary } from "../block-correction.ts"
import {
  abortInFlightCompaction,
  clearCompactionFailureRecorded,
  consumeCompactionFailureRecorded,
  endCompactionRequest,
  isCompactionInFlight,
} from "../inflight.ts"
import { clearCompactionProgress } from "../progress.ts"
import { blockMarker } from "../render.ts"
import { commitPending, commitPendingCorrections, dropPending, retryPending, type State } from "../state.ts"
import { stateStore } from "../state-store.ts"
import type { CompactionEventType } from "./constants.ts"

/** 输入：会话消息列表；输出：最后一条 completed compaction 的摘要；没有时 undefined。 */
function latestCompletedSummary(messages: readonly unknown[]): string | undefined {
  let latest: string | undefined
  for (const message of messages) {
    const record = message as { readonly type?: unknown; readonly status?: unknown; readonly summary?: unknown }
    if (record.type === "compaction" && record.status === "completed" && typeof record.summary === "string") {
      latest = record.summary
    }
  }
  return latest
}

/** 输入：上下文 + sessionID + 可选已读消息列表；输出：读取状态与最新 completed compaction 的摘要文本。 */
async function readLatestCompletedSummaryResult(
  ctx: Plugin.Context,
  sessionID: string,
  messages?: readonly unknown[],
): Promise<{ readonly ok: true; readonly summary: string | undefined } | { readonly ok: false }> {
  try {
    const list = messages ?? (await ctx.session.context({ sessionID }))
    return { ok: true, summary: latestCompletedSummary(list) }
  } catch {
    return { ok: false }
  }
}

/** 输入：上下文 + sessionID + 可选已读消息列表；输出：最新 completed compaction 的摘要文本。 */
async function readLatestCompletedSummary(
  ctx: Plugin.Context,
  sessionID: string,
  messages?: readonly unknown[],
): Promise<string | undefined> {
  const result = await readLatestCompletedSummaryResult(ctx, sessionID, messages)
  return result.ok ? result.summary : undefined
}

/**
 * 输入：服务端上下文 + sessionID + 块 id + 可选已读取的消息列表。
 * 输出：最新 compaction 是否包含该块。
 * 预期：调用方已经读历史时直接复用，避免同一事件里重复调用 session.context。
 */
export async function hasBlockInLatestCompaction(
  ctx: Plugin.Context,
  sessionID: string,
  blockId: string,
  messages?: readonly unknown[],
): Promise<boolean> {
  const latestSummary = await readLatestCompletedSummary(ctx, sessionID, messages)
  if (latestSummary === undefined) return false
  return latestSummary.includes(blockMarker(blockId))
}

/** 输入：状态；输出：pending 与纯纠错压缩对账后的状态。 */
export async function reconcile(ctx: Plugin.Context, sessionID: string, state: State): Promise<State> {
  if (!state.pending) {
    if (state.pendingCorrections !== undefined && state.pendingCorrections.length > 0) {
      const latestSummary = await readLatestCompletedSummary(ctx, sessionID)
      if (
        latestSummary !== undefined &&
        allCorrectionsPresentInSummary(latestSummary, state.blocks, state.pendingCorrections)
      ) {
        return commitPendingCorrections(state)
      }
    }
    return state
  }
  const result = await readLatestCompletedSummaryResult(ctx, sessionID)
  if (!result.ok) return state
  const found = result.summary?.includes(blockMarker(state.pending.id)) ?? false
  return found ? commitPending(state) : dropPending(state, "pending compaction not found after restart")
}

/**
 * 输入：服务端上下文 + 事件类型 + sessionID + 事件自带错误（仅 failed 有）。
 * 输出：无。
 * 预期：只有最新 checkpoint 包含 pending marker 才转正；失败时保留 phase 让下一次请求重试。
 *       事件 error 优先于 state.lastError——钩子没跑过的失败（如 OpenCode 在钩子前判定
 *       「无可压缩内容」）state 里没有任何错误记录，只能从事件拿真实原因。
 */
export async function handleCompactionEvent(
  ctx: Plugin.Context,
  type: CompactionEventType,
  sessionID: string,
  eventError?: string,
  messages?: readonly unknown[],
): Promise<void> {
  const wasInFlight = isCompactionInFlight(sessionID)
  // 宿主宣告本次压缩结束或失败（包括钩子前就拒绝的 nothing to compact），释放挂起的发起权。
  endCompactionRequest(sessionID)
  if (type === "failed") {
    // 宿主已宣告本次压缩失败/取消：立即叫停仍在后台运行的压缩钩子并清掉侧栏进度条，
    // 防止用户按 Esc 中断后压缩还在偷偷跑后续阶段。
    abortInFlightCompaction(sessionID)
    clearCompactionProgress(sessionID)
  } else {
    clearCompactionProgress(sessionID)
  }
  await stateStore(ctx.storage).transact(sessionID, async (state) => {
    if (type === "ended") {
      clearCompactionFailureRecorded(sessionID)
      if (!state.pending) {
        if (state.pendingCorrections !== undefined && state.pendingCorrections.length > 0) {
          // 纯纠错压缩：只有确认最新 checkpoint 真的包含纠错后正文才转正并清除，
          // 避免编辑前的迟到 compaction.ended 误清较新的尾部纠错。
          const latestSummary = await readLatestCompletedSummary(ctx, sessionID, messages)
          if (
            latestSummary !== undefined &&
            allCorrectionsPresentInSummary(latestSummary, state.blocks, state.pendingCorrections)
          ) {
            return {
              next: { ...commitPendingCorrections(state), nudgeCount: 0 },
              result: undefined,
            }
          }
          return { result: undefined }
        }
        if (state.phase !== undefined || state.attempts === 0) return { result: undefined }
        return { next: { ...state, attempts: 0 }, result: undefined }
      }
      // 事件可能晚到：只有最新 checkpoint 确实包含这个 pending 才转正，
      // 否则它属于下一层 compaction，留给下一次 ended。
      if (await hasBlockInLatestCompaction(ctx, sessionID, state.pending.id, messages)) {
        const committed = commitPending(state)
        // 压缩成功后清掉提醒基线：下一次 maybeNudge 会用压缩后的内容量重新建立，
        // 不再拿整段 prompt 的旧口径当基线（否则新口径的内容量会被判成负增长）。
        return {
          next: { ...committed, nudgeCount: 0 },
          result: undefined,
        }
      }
      return { result: undefined }
    }

    const detail = eventError ?? state.lastError ?? "compaction failed"
    // 「没有可压缩内容」不是本层失败：说明已经压干净了（或钩子前就没东西可压）。
    // 把它计进 attempts / lastError 会在链尾留下一条假失败，掩盖真实错误。
    if (/nothing to compact/i.test(detail)) {
      consumeCompactionFailureRecorded(sessionID)
      if (state.pending !== undefined || state.attempts === 0) return { result: undefined }
      return {
        next: { ...state, attempts: 0 },
        result: undefined,
      }
    }
    // 用户打断（session.interrupt）是假失败：宿主把 compact fiber 标记 interrupted，
    // 但钩子里的摘要请求可能仍在跑并随后 save(pending)。此时清 pending 会和钩子的
    // save 竞态，最终留下「pending 在场 + lastError 丢失」的悬空状态，把 auto 卡死在
    // blockedByState 上。
    // 钩子已收尾（非 in-flight）且 pending 在场：摘要确实产出落盘了（钩子 save 在
    // endCompaction 之前），直接转正——宁可摘要重复展示，也不让会话卡死。
    if (/interrupted|aborted|cancelled/i.test(detail)) {
      consumeCompactionFailureRecorded(sessionID)
      if (state.pending !== undefined && !wasInFlight) {
        return { next: commitPending(state), result: undefined }
      }
      return { result: undefined }
    }
    // 钩子从未运行的失败（state 里没有任何本层错误记录）且已排下一层 phase：
    // 典型是历史里只剩 checkpoint，OpenCode 在钩子前就判定无可压缩内容。
    // 这不是本层失败，保留 phase 等下一次带真实消息的压缩，不计 attempts。
    if (eventError !== undefined && state.lastError === undefined && state.phase !== undefined) {
      consumeCompactionFailureRecorded(sessionID)
      return state.attempts === 0 ? { result: undefined } : { next: { ...state, attempts: 0 }, result: undefined }
    }
    // handleCompaction 抛错前已原子递增 attempts 并落盘 lastError/phase；
    // 宿主随后派发的 session.compaction.failed 不得再次递增 attempts，避免单次失败计成 2 次。
    if (consumeCompactionFailureRecorded(sessionID)) {
      if (state.pending === undefined) return { result: undefined }
      const next: State = { ...state }
      delete (next as { pending?: State["pending"] }).pending
      delete (next as { pendingAt?: State["pendingAt"] }).pendingAt
      return { next, result: undefined }
    }
    // 本层失败：保留 phase，下一次请求由 auto 重新入队；达到上限后 retryPending 会清掉 phase。
    if (state.phase !== undefined) {
      return { next: retryPending(state, detail), result: undefined }
    }
    // T1 没有下一层可重试：丢弃 pending，记录真实原因。
    return { next: dropPending(state, detail), result: undefined }
  })
}
