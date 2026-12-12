import type { Plugin } from "@opencode/plugin"

import { CHECKPOINT_PREFIX } from "../shared/parts.ts"
import type { ModelIdentity } from "../shared/settings.ts"
import { createStats, mergeMetadata, parseStats, STATS_KEY, type ContextStats } from "../shared/stats.ts"
import { DEFAULT_BUCKET_COEFS, estimateCategories, type MessageLike } from "../shared/tokens.ts"
import { calibrationCoefs } from "./calibration.ts"
import { isSessionDeleted } from "./deleted-sessions.ts"
import { updateSessionMetadata } from "./session-metadata.ts"
import { sessionMessagesToMessageLikes } from "./session-message.ts"

/** 输入：任意对象；输出：模型身份或 undefined。 */
function readModelIdentity(raw: unknown): ModelIdentity | undefined {
  if (typeof raw !== "object" || raw === null) return undefined
  const record = raw as Record<string, unknown>
  const model = record["model"]
  if (typeof model !== "object" || model === null) return undefined
  const m = model as Record<string, unknown>
  const providerID = m["providerID"]
  const id = m["id"]
  if (typeof providerID !== "string" || typeof id !== "string" || providerID.length === 0 || id.length === 0) {
    return undefined
  }
  return { providerID, id }
}

/** 输入：原始 session.context 消息列表；输出：最后一条带模型信息的模型身份。 */
function latestModelFromMessages(messages: readonly unknown[]): ModelIdentity | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const model = readModelIdentity(messages[index])
    if (model !== undefined) return model
  }
  return undefined
}

/** 输入：单条 compaction 摘要文本；输出：可被 estimateCategories 计数的消息。 */
function compactionMessageLike(summary: string): MessageLike {
  if (summary.trimStart().startsWith(CHECKPOINT_PREFIX)) {
    return { role: "user", content: [{ type: "text", text: summary }] }
  }
  return { role: "user", content: [{ type: "compaction", text: summary }] }
}

/**
 * 输入：ctx.session.context 返回的持久化消息 + 可选摘要覆盖。
 * 输出：从最近一次 completed compaction 开始的活动窗口消息列表。
 * 预期：compaction 之前的旧原文已被折叠，不再计入当前上下文构成。
 */
function activeWindowMessages(
  rawMessages: readonly unknown[],
  summaryOverride?: string,
): readonly MessageLike[] {
  let latestCompaction = -1
  for (let index = 0; index < rawMessages.length; index += 1) {
    const record = rawMessages[index] as { readonly type?: unknown; readonly status?: unknown } | undefined
    if (record?.type === "compaction" && record.status === "completed") {
      latestCompaction = index
    }
  }
  const slice = latestCompaction >= 0 ? rawMessages.slice(latestCompaction) : rawMessages
  const out: MessageLike[] = []
  let replacedCompaction = false
  for (const item of slice) {
    const record =
      typeof item === "object" && item !== null ? (item as Record<string, unknown>) : undefined
    if (record?.["type"] === "compaction" && record["status"] === "completed") {
      const summary =
        summaryOverride ?? (typeof record["summary"] === "string" ? record["summary"] : "")
      if (summary.length > 0) out.push(compactionMessageLike(summary))
      replacedCompaction = true
      continue
    }
    out.push(...sessionMessagesToMessageLikes([item]))
  }
  if (!replacedCompaction && summaryOverride !== undefined && summaryOverride.length > 0) {
    out.unshift(compactionMessageLike(summaryOverride))
  }
  return out
}

export interface RecomputeStatsOptions {
  /** 已知的上一份统计；缺省时从 session.metadata 读取，用于保留 system 与 tools。 */
  readonly previous?: ContextStats | undefined
  /** 调用方已经拿到的 session.metadata；给出时不再重复查询宿主。 */
  readonly metadata?: Record<string, unknown> | undefined
  /** 调用方已经读取的会话消息；给出时不再重复调用 session.context。 */
  readonly messages?: readonly unknown[] | undefined
  /** 块编辑后用最新渲染的摘要正文覆盖旧 compaction 摘要。 */
  readonly summaryOverride?: string | undefined
}

/** 输入：前后两份统计；输出：七类计数与总量是否完全一致（忽略时间戳）。 */
function sameStatsValues(left: ContextStats, right: ContextStats): boolean {
  return (
    left.system === right.system &&
    left.tools === right.tools &&
    left.tool === right.tool &&
    left.text === right.text &&
    left.recent === right.recent &&
    left.summaries === right.summaries &&
    left.media === right.media &&
    left.estimatedTotal === right.estimatedTotal
  )
}

/**
 * 输入：服务端插件上下文 + sessionID + 可选覆盖参数。
 * 输出：重算后的 ContextStats（失败或会话已删除时 undefined）。
 * 预期：在 compaction 结束、消息回退或块编辑后立即更新 session metadata；
 *       若所有计数均未变化且无摘要覆盖，则跳过无意义的 metadata 写盘与事件广播。
 */
export async function recomputeSessionStats(
  ctx: Plugin.Context,
  sessionID: string,
  options?: RecomputeStatsOptions,
): Promise<ContextStats | undefined> {
  if (isSessionDeleted(sessionID)) return undefined
  let rawMessages: readonly unknown[]
  if (options?.messages !== undefined) {
    rawMessages = options.messages
  } else {
    try {
      rawMessages = await ctx.session.context({ sessionID })
    } catch {
      return undefined
    }
  }
  const previous =
    options?.previous ??
    (options?.metadata !== undefined
      ? parseStats(options.metadata[STATS_KEY])
      : parseStats((await ctx.session.get({ sessionID }).catch(() => undefined))?.metadata?.[STATS_KEY]))
  const model = latestModelFromMessages(rawMessages)
  const coefs =
    model === undefined ? DEFAULT_BUCKET_COEFS : await calibrationCoefs(ctx.storage, model)
  const messages = activeWindowMessages(rawMessages, options?.summaryOverride)
  const estimated = estimateCategories({ system: [], tools: {}, messages }, coefs)
  const stats = createStats(
    {
      ...estimated,
      system: previous?.system ?? 0,
      tools: previous?.tools ?? 0,
    },
    Date.now(),
  )
  const shouldWrite =
    options?.summaryOverride !== undefined || previous === undefined || !sameStatsValues(previous, stats)
  if (shouldWrite) {
    try {
      await updateSessionMetadata(ctx, sessionID, (metadata) => mergeMetadata(metadata, stats))
    } catch {
      // metadata 更新失败仍返回重算结果供 RPC 直接使用
    }
  }
  return stats
}
