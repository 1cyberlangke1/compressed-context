import { stringify, toolInput, toolResult, toolResultText } from "../shared/parts.ts"
import type { ContentPartLike, MessageLike } from "./select.ts"

/** 单条工具输出最多保留的字符数。 */
const TOOL_RESULT_MAX = 2_000
/** 工具调用参数最多保留的字符数。 */
const TOOL_INPUT_MAX = 500
/** 整份 transcript 的字符上限，防止侧调用自身溢出。 */
const TRANSCRIPT_MAX = 200_000

function truncate(value: string, max: number): string {
  if (value.length <= max) return value
  let end = max
  if (end > 0) {
    const last = value.charCodeAt(end - 1)
    const next = value.charCodeAt(end)
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1
  }
  return `${value.slice(0, end)}…[truncated]`
}

function hasRenderableContent(message: MessageLike): boolean {
  if (typeof message.text === "string" && message.text.length > 0) return true
  const content: readonly ContentPartLike[] = Array.isArray(message.content) ? message.content : []
  for (const part of content) {
    if (part.type === "text") {
      if ((part.text ?? "").length > 0) return true
      continue
    }
    if (part.type === "tool" || part.type === "tool-call" || part.type === "tool-result") {
      return true
    }
  }
  return false
}

function renderMessage(message: MessageLike): string {
  const lines: string[] = []
  if (typeof message.text === "string" && message.text.length > 0) {
    lines.push(message.role === "user" ? `[User]\n${message.text}` : message.text)
  }
  const content: readonly ContentPartLike[] = Array.isArray(message.content)
    ? message.content
    : []
  for (const part of content) {
    if (part.type === "text") {
      const text = part.text ?? ""
      if (text.length > 0) lines.push(message.role === "user" ? `[User]\n${text}` : text)
      continue
    }
    if (part.type === "tool") {
      lines.push(`[Tool call ${part.name ?? "?"}] ${truncate(stringify(toolInput(part)), TOOL_INPUT_MAX)}`)
      lines.push(`[Tool result ${part.name ?? "?"}] ${truncate(toolResultText(toolResult(part)), TOOL_RESULT_MAX)}`)
      continue
    }
    if (part.type === "tool-call") {
      lines.push(`[Tool call ${part.name ?? "?"}] ${truncate(stringify(toolInput(part)), TOOL_INPUT_MAX)}`)
      continue
    }
    if (part.type === "tool-result") {
      lines.push(`[Tool result ${part.name ?? "?"}] ${truncate(toolResultText(toolResult(part)), TOOL_RESULT_MAX)}`)
    }
  }
  return lines.join("\n")
}

/**
 * 输入：可压缩消息。
 * 输出：给侧调用使用的纯文本 transcript。
 * 预期：跳过 reasoning/media；工具输出截断；整体超限时丢弃最老的消息。
 */
export function buildTranscript(messages: readonly MessageLike[]): string {
  const kept: string[] = []
  let total = 0
  let i = messages.length - 1
  for (; i >= 0; i -= 1) {
    const message = messages[i]
    if (message === undefined) continue
    const rendered = renderMessage(message)
    if (rendered.length === 0) continue
    const nextTotal = total + rendered.length + 2
    if (kept.length > 0 && nextTotal > TRANSCRIPT_MAX) break
    kept.push(rendered)
    total = nextTotal
  }
  let omitted = 0
  for (; i >= 0; i -= 1) {
    const message = messages[i]
    if (message !== undefined && hasRenderableContent(message)) {
      omitted += 1
    }
  }
  kept.reverse()
  const prefix = omitted > 0 ? `[older messages omitted: ${omitted.toString()}]\n\n` : ""
  return prefix + kept.join("\n\n")
}
