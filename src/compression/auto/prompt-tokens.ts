import type { Plugin } from "@opencode/plugin"

import { setBounded, weakMapEntry } from "../../shared/bounded.ts"

/** 输入：真实 usage tokens；输出：本轮 prompt token 总数。 */
export function promptTokens(tokens: {
  readonly input: number
  readonly cache: { readonly read: number; readonly write: number }
}): number {
  return tokens.input + tokens.cache.read + tokens.cache.write
}

/** 每个插件实例最近一次 step 的真实 prompt token；避免每次 context 都读整段历史。 */
const promptTokenCache = new WeakMap<Plugin.Context, Map<string, number>>()

/** 单实例最多缓存多少个会话；超出按插入顺序淘汰。 */
const PROMPT_TOKEN_CACHE_MAX = 128

/** session.context 单条消息的最小类型。 */
export type ContextMessage = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]

/** 输入：插件上下文 + 会话 + 本次真实 tokens；输出：无；预期：有正 prompt 时更新并限量。 */
export function rememberPromptTokens(
  ctx: Plugin.Context,
  sessionID: string,
  tokens: {
    readonly input: number
    readonly cache: { readonly read: number; readonly write: number }
  },
): void {
  const total = promptTokens(tokens)
  if (!Number.isFinite(total) || total <= 0) return
  setBounded(weakMapEntry(promptTokenCache, ctx, () => new Map()), sessionID, total, PROMPT_TOKEN_CACHE_MAX)
}

/** 输入：插件上下文 + 会话；输出：缓存的真实 prompt token；没有时 undefined。 */
export function cachedPromptTokens(ctx: Plugin.Context, sessionID: string): number | undefined {
  return promptTokenCache.get(ctx)?.get(sessionID)
}

/** 输入：会话消息列表；输出：最近一次 completed compaction 之后最后一条带正 usage 的 assistant prompt token。 */
export function promptTokensFrom(messages: readonly ContextMessage[]): number | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    // 已完成的 compaction 之前的 assistant usage 属于压缩前旧上下文，不能再当当前 prompt 规模。
    if (message?.type === "compaction" && message.status === "completed") return undefined
    if (message?.type !== "assistant" || message.tokens === undefined) continue
    const total = promptTokens(message.tokens)
    if (Number.isFinite(total) && total > 0) return total
  }
  return undefined
}

/** 输入：插件上下文 + 会话；输出：无；预期：会话删除或压缩后丢掉过期真实值。 */
export function forgetPromptTokens(ctx: Plugin.Context, sessionID: string): void {
  promptTokenCache.get(ctx)?.delete(sessionID)
}

/** 缓存未命中时读取会话历史并提取/回写最新 prompt token，返回结果与读取到的消息列表（供调用方复用）。 */
export async function loadMeasuredPromptTokens(
  ctx: Plugin.Context,
  sessionID: string,
  messages?: readonly ContextMessage[],
): Promise<{ readonly tokens: number | undefined; readonly messages: readonly ContextMessage[] | undefined }> {
  const cached = cachedPromptTokens(ctx, sessionID)
  if (cached !== undefined) return { tokens: cached, messages }
  let list: readonly ContextMessage[] | undefined = messages
  if (list === undefined) {
    try {
      list = await ctx.session.context({ sessionID })
    } catch {
      return { tokens: undefined, messages: undefined }
    }
  }
  const total = promptTokensFrom(list)
  if (total !== undefined) rememberPromptTokens(ctx, sessionID, { input: total, cache: { read: 0, write: 0 } })
  return { tokens: total, messages: list }
}

/**
 * 输入：服务端上下文 + sessionID + 可选已读取的消息列表。
 * 输出：最后一个 assistant 的真实 prompt token；没有 usage 时 undefined。
 * 预期：优先用 step 事件缓存的真实值；调用方已读取历史时复用同一份消息，避免同轮重复 RPC。
 */
export async function measuredPromptTokens(
  ctx: Plugin.Context,
  sessionID: string,
  messages?: readonly ContextMessage[],
): Promise<number | undefined> {
  return (await loadMeasuredPromptTokens(ctx, sessionID, messages)).tokens
}
