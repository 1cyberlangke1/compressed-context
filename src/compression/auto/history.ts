import type { Plugin } from "@opencode/plugin"

import { CORRECTION_HEADER } from "../../shared/parts.ts"
import { NUDGE_PREFIX } from "../nudge.ts"
import type { ContextMessage } from "./prompt-tokens.ts"

/**
 * 输入：一条消息及其去除首尾空白后的正文。
 * 输出：是否为被动/内部注入的 synthetic 消息（不应充当新回合推进依据）。
 * 预期：过滤掉本插件的提醒/纠错消息以及压缩后立刻注入的被动提示（reminder/timePulse/subagentModelGuard），
 *       避免刚压缩完就被被动提示误触发二次压缩，破坏刚建立的前缀缓存。
 */
function isPassiveSynthetic(message: unknown, text: string): boolean {
  if (text.startsWith(NUDGE_PREFIX) || text.startsWith(CORRECTION_HEADER)) return true
  if (typeof message !== "object" || message === null) return false
  const meta = (message as { readonly metadata?: unknown }).metadata
  if (typeof meta !== "object" || meta === null) return false
  const record = meta as Record<string, unknown>
  return record["reminder"] === true || record["timePulse"] === true || record["subagentModelGuard"] === true
}

/**
 * 输入：一条 session 消息。
 * 输出：它的正文。
 * 预期：不同版本把正文放在 `text` 或 `content[].text`，两种都要认；都没有就返回空串，绝不抛错。
 */
function messageTextOf(message: unknown): string {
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
    let assistantCount = 0
    for (let index = latest + 1; index < messages.length; index += 1) {
      const message = messages[index]
      if (message === undefined) continue
      if (mode === "user") {
        // 单回合连续多步工具循环（>=2 步 assistant）：即使一直未触发 user/synthetic 续跑，
        // 越过阈值时也必须允许自动压缩，避免单回合把窗口撑爆；单步收尾输出（count===1）仍拦截防误触。
        if (message.type === "assistant") {
          assistantCount += 1
          if (assistantCount >= 2) return true
          continue
        }
        if (message.type !== "user" && message.type !== "synthetic") continue
        const text = messageTextOf(message).trim()
        if (text.length === 0) continue
        if (message.type === "user") {
          if (!text.startsWith(NUDGE_PREFIX) && !text.startsWith(CORRECTION_HEADER)) return true
        } else if (!isPassiveSynthetic(message, text)) {
          return true
        }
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
