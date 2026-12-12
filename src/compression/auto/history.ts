import type { Plugin } from "@opencode/plugin"

import { NUDGE_PREFIX } from "../nudge.ts"
import type { ContextMessage } from "./prompt-tokens.ts"

/**
 * 输入：一条 session 消息。
 * 输出：它的正文。
 * 预期：不同版本把正文放在 `text` 或 `content[].text`，两种都要认；都没有就返回空串，绝不抛错。
 */
export function messageTextOf(message: unknown): string {
  if (typeof message !== "object" || message === null) return ""
  const record = message as Record<string, unknown>
  const direct = record["text"]
  if (typeof direct === "string") return direct
  const content = record["content"]
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => {
      if (typeof part !== "object" || part === null) return ""
      const text = (part as Record<string, unknown>)["text"]
      return typeof text === "string" ? text : ""
    })
    .join("")
}

/**
 * 输入：插件上下文 + sessionID + 判定模式（`user`：新用户消息；`content`：任意可压新内容）
 *       + 可选已读取的消息列表。
 * 输出：最近一次 completed compaction 之后是否满足条件。
 * 预期：没有 compaction 或读不到历史时返回 true；过滤掉本插件自己注入的提醒消息。
 *       调用方已读取历史时直接复用，避免同一轮重复调用 session.context。
 */
export async function hasSinceCompaction(
  ctx: Plugin.Context,
  sessionID: string,
  mode: "user" | "content",
  cachedMessages?: readonly ContextMessage[],
): Promise<boolean> {
  try {
    const messages = cachedMessages ?? (await ctx.session.context({ sessionID }))
    let latest = -1
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]
      if (message?.type === "compaction" && message.status === "completed") latest = index
    }
    if (latest < 0) return true
    for (let index = latest + 1; index < messages.length; index += 1) {
      const message = messages[index]
      if (message === undefined) continue
      if (mode === "user") {
        if (message.type !== "user") continue
        const text = messageTextOf(message).trim()
        if (text.length > 0 && !text.startsWith(NUDGE_PREFIX)) return true
      } else {
        if (message.type === "compaction") continue
        if (messageTextOf(message).trim().length > 0) return true
        const content = (message as { readonly content?: unknown }).content
        if (Array.isArray(content) && content.length > 0) return true
      }
    }
    return false
  } catch {
    return true
  }
}
