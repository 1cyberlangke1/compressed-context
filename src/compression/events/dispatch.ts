import type { Plugin } from "@opencode/plugin"

import { addBounded } from "../../shared/bounded.ts"
import { sameLocation, type LocationLike } from "../../shared/location.ts"
import { flushCacheHistorySamples, recordCacheHistory } from "../cache-history.ts"
import { flushAllScaleFeedback } from "../estimate-scale.ts"
import { abortInFlightCompaction, endCompactionRequest } from "../inflight.ts"
import { clearCompactionProgress } from "../progress.ts"
import { withSessionLock } from "../session-lock.ts"
import { forgetSessionSnapshot } from "../session-ownership.ts"
import { recomputeSessionStats } from "../session-stats.ts"
import { forgetStateCache } from "../state.ts"
import { forgetSession } from "./cleanup.ts"
import { handleCompactionEvent } from "./compaction.ts"
import {
  HANDLED_EVENT_TYPES,
  type CompactionEventType,
  type EventSubscribeOptions,
  type SessionEventOptions,
} from "./constants.ts"

/** 归属/迁出集合的最大条目数，防止长生命周期进程内存无限增长。 */
const MAX_OWNED_SESSIONS = 2000

/** 输入：事件里未校验的 location 字段；输出：可比较的 location，形状不对时 undefined。 */
function readLocation(value: unknown): LocationLike | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const record = value as Record<string, unknown>
  const directory = record["directory"]
  if (typeof directory !== "string") return undefined
  const workspaceID = record["workspaceID"]
  if (workspaceID !== undefined && typeof workspaceID !== "string") return undefined
  return { directory, workspaceID }
}

/** 输入：事件里未校验的 tokens 字段；输出：规范化后的 usage，形状不对时 undefined。 */
function readStepTokens(raw: unknown): {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
} | undefined {
  if (typeof raw !== "object" || raw === null) return undefined
  const record = raw as Record<string, unknown>
  const input = record["input"]
  if (typeof input !== "number" || !Number.isFinite(input)) return undefined
  const finite = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0)
  const cache =
    typeof record["cache"] === "object" && record["cache"] !== null
      ? (record["cache"] as Record<string, unknown>)
      : {}
  return {
    input,
    output: finite(record["output"]),
    reasoning: finite(record["reasoning"]),
    cache: { read: finite(cache["read"]), write: finite(cache["write"]) },
  }
}

/**
 * 输入：插件上下文 + 可选清理回调。
 * 输出：订阅会话事件并返回取消函数。
 * 预期：compaction 成功/失败对账 pending；usage.updated/idle 补写缓存历史；
 *       idle 清理内存；deleted 清理内存与 storage。
 */
export function startSessionEvents(
  ctx: Plugin.Context,
  options: SessionEventOptions = {},
): () => void {
  const controller = new AbortController()
  // 本实例确认过归属的会话。session.deleted 之后已经查不到会话，
  // 只能靠这份集合判断“这条删除事件是不是我负责清理的”。
  const owned = new Set<string>()
  // 已通过 session.moved 明确迁走的会话；宿主查询可能晚于事件更新，不能再从 get 结果重新认领。
  const disowned = new Set<string>()

  /**
   * 输入：sessionID。
   * 输出：会话是否属于本实例 location。
   * 预期：查询失败或查不到一律视为不属于——宁可漏记一次，也不能跨 location 重复记账。
   */
  const owns = async (sessionID: string): Promise<boolean> => {
    if (owned.has(sessionID)) return true
    if (disowned.has(sessionID)) return false
    const session = await ctx.session.get({ sessionID }).catch(() => undefined)
    if (!sameLocation(session?.location, ctx.location)) return false
    addBounded(owned, sessionID, MAX_OWNED_SESSIONS)
    return true
  }

  /** 输入：单条事件；输出：无；预期：处理一条事件，异常由外层兜住，不影响后续事件。 */
  const handleEvent = async (event: {
    readonly type: string
    readonly data: unknown
    readonly location?: unknown
  }): Promise<void> => {
    switch (event.type) {
      case "session.step.ended": {
        const data = event.data as {
          sessionID: string
          assistantMessageID?: string
          tokens?: unknown
        }
        // 没有 messageID 的样本无法去重，写进去会和其它空串样本互相吞掉。
        const messageID = data.assistantMessageID
        if (typeof messageID !== "string" || messageID.length === 0) return
        const tokens = readStepTokens(data.tokens)
        if (tokens === undefined || options.onStepEnded === undefined) return
        if (!(await owns(data.sessionID))) return
        await options.onStepEnded({ sessionID: data.sessionID, messageID, tokens })
        return
      }
      case "session.compaction.ended":
      case "session.compaction.failed": {
        const data = event.data as { sessionID: string; error?: { message?: string } }
        if (!(await owns(data.sessionID))) return
        const type: CompactionEventType = event.type === "session.compaction.ended" ? "ended" : "failed"
        if (type === "failed") {
          abortInFlightCompaction(data.sessionID)
          endCompactionRequest(data.sessionID)
          clearCompactionProgress(data.sessionID)
        }
        const failure =
          event.type === "session.compaction.failed"
            ? (data.error?.message ?? "compaction failed")
            : undefined
        // 一次读取同时供应 pending 对账与统计刷新；统计不能再用压缩前的旧消息列表。
        const messages = await ctx.session.context({ sessionID: data.sessionID }).catch(() => undefined)
        await handleCompactionEvent(ctx, type, data.sessionID, failure, messages)
        // 压缩收尾是天然 flush 点：把内存里攒的历史样本与倍率落盘。
        await flushCacheHistorySamples(ctx.storage, data.sessionID)
        await flushAllScaleFeedback(ctx.storage)
        if (type === "ended") {
          const statsOptions = messages === undefined ? undefined : { messages }
          await recomputeSessionStats(ctx, data.sessionID, statsOptions)
          await options.onCompactionEnded?.(data.sessionID)
        }
        return
      }
      case "session.revert.committed": {
        const data = event.data as { sessionID: string }
        if (!(await owns(data.sessionID))) return
        await recomputeSessionStats(ctx, data.sessionID)
        return
      }
      case "session.usage.updated": {
        const data = event.data as { sessionID: string }
        if (!(await owns(data.sessionID))) return
        // usage.updated 每个 step 都发；全量拉 session.context 在这里纯属重复工作——
        // 主请求样本已由 step.ended 的增量路径 (onStepEnded) 记录，辅助请求由
        // generate/title 等钩子直接记账。这里只确认归属，不拉整段上下文。
        // 真正的全量补写留给同轮结束的 session.execution.succeeded 只做一次。
        return
      }
      case "session.execution.succeeded": {
        const data = event.data as { sessionID: string }
        if (!(await owns(data.sessionID))) return
        await recordCacheHistory(ctx, data.sessionID)
        // 一轮结束：把内存里攒的历史样本与倍率落盘（debounce 之外的最后一道保险）。
        await flushCacheHistorySamples(ctx.storage, data.sessionID)
        await flushAllScaleFeedback(ctx.storage)
        await options.onSessionIdle?.(data.sessionID)
        return
      }
      case "session.moved": {
        const data = event.data as { sessionID: string; location?: unknown }
        // 移动事件同时投给旧 location 与新 location 的实例：先让旧归属立即失效。
        owned.delete(data.sessionID)
        await options.onSessionMoved?.(data.sessionID)
        forgetSessionSnapshot(ctx, data.sessionID)
        // 归属切换前先失效进程内状态快照并落盘缓冲样本与倍率：
        // 新 location 立即读盘，旧实例的 5s 缓存与未落盘样本不能跨 location 生效。
        forgetStateCache(ctx.storage, data.sessionID)
        await flushCacheHistorySamples(ctx.storage, data.sessionID)
        await flushAllScaleFeedback(ctx.storage)
        // payload 的 data.location 是真实目的地；信封 location 是源 location，不能拿来兜底。
        // 读不到目的地说明载荷缺失/损坏，按已迁走处理，宁可漏记也不能把旧会话重新认领。
        const destination = readLocation(data.location)
        if (sameLocation(destination, ctx.location)) {
          disowned.delete(data.sessionID)
          addBounded(owned, data.sessionID, MAX_OWNED_SESSIONS)
        } else {
          addBounded(disowned, data.sessionID, MAX_OWNED_SESSIONS)
        }
        return
      }
      case "session.model.selected": {
        // 快照里带 model：换模型后统计/取值必须重新查询，不能继续用旧模型。
        const data = event.data as { sessionID: string }
        forgetSessionSnapshot(ctx, data.sessionID)
        return
      }
      case "session.deleted": {
        const data = event.data as { sessionID: string }
        // 删除是全局事实：事件通常带 location，但不能据此只清一个实例；
        // 本实例可能通过钩子/工具写过 state 却没进 owned。
        // 因此不按 owned 过滤：统一打墓碑并清理（存储 key 全局共享，重复删除无害），
        // 否则在途压缩收尾会把刚删掉的会话写回来。
        owned.delete(data.sessionID)
        disowned.delete(data.sessionID)
        abortInFlightCompaction(data.sessionID)
        endCompactionRequest(data.sessionID)
        clearCompactionProgress(data.sessionID)
        await forgetSession(ctx, data.sessionID)
        options.onSessionDeleted?.(data.sessionID)
        return
      }
    }
  }

  /** 输入：事件里未校验的载荷；输出：会话 ID；缺失或形状不对时 undefined。 */
  const readSessionID = (raw: unknown): string | undefined => {
    if (typeof raw !== "object" || raw === null) return undefined
    const value = (raw as Record<string, unknown>)["sessionID"]
    return typeof value === "string" && value.length > 0 ? value : undefined
  }

  /** 每个会话的串行队列；同一会话按到达顺序处理，不同会话互不阻塞。 */
  const chains = new Map<string, Promise<void>>()

  /**
   * 输入：sessionID + 处理任务。
   * 输出：无。
   * 预期：任务挂到该会话队尾；完成后删除空队列。
   *       慢任务（压缩对账要读 session.context）不再拖住其它会话的记账。
   */
  const enqueue = (sessionID: string, task: () => Promise<void>): void => {
    void withSessionLock(chains, sessionID, () =>
      task().catch(() => {
        // 单条事件失败不能让订阅退出：事件流没有重放，退出就再也不会收到后续事件。
      }),
    )
  }

  void (async () => {
    try {
      // types 让新宿主在源头只投本插件处理的事件；旧宿主忽略该字段，
      // 下面的 switch 守卫保持不变，未知类型仍被忽略。
      const subscribeOptions: EventSubscribeOptions = {
        signal: controller.signal,
        types: HANDLED_EVENT_TYPES,
      }
      for await (const event of ctx.event.subscribe(subscribeOptions)) {
        const sessionID = readSessionID(event.data)
        if (sessionID === undefined) continue
        enqueue(sessionID, () => handleEvent(event))
      }
    } catch {
      // aborted or disconnected；下一次事件或启动对账会补上
    }
  })()
  return () => {
    controller.abort()
  }
}
