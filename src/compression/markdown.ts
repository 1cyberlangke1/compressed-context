import type { MarkdownSummary } from "./schema.ts"

const HEADING_RE = /^[ \t]*#{1,6}\s+(.+)$/m
const BULLET_RE = /^[\u2022\-*]\s+/

/** 输入：文本 + 上限；输出：截断后的文本（不拆开 UTF-16 代理对）。 */
function clamp(text: string, max: number): string {
  if (!Number.isFinite(max) || max <= 0) return ""
  if (text.length <= max) return text
  const code = text.charCodeAt(max - 1)
  const end = code >= 0xd800 && code <= 0xdbff ? max - 1 : max
  return text.slice(0, end).trimEnd()
}

/**
 * 输入：Markdown 正文。
 * 输出：块标题；预期：第一个标题 > 第一个非空行 > untitled，去 bullet，最多 60 字符。
 */
export function deriveMarkdownTitle(text: string): string {
  const heading = HEADING_RE.exec(text)
  const source = heading !== null ? heading[1] ?? "" : (text.split("\n").find((line) => line.trim().length > 0) ?? "")
  const cleaned = source.trim().replace(BULLET_RE, "")
  return cleaned.length === 0 ? "untitled" : clamp(cleaned, 60)
}

const HEADING_LINE_RE = /^#{1,6}\s+(.+)$/

/**
 * 输入：Markdown 正文。
 * 输出：用于候选描述的短目标；预期：标题后的第一个非空非标题行，最多 160 字符。
 */
export function markdownGoal(text: string): string {
  let headingSeen = false
  let firstNonEmpty = ""
  let pos = 0
  const n = text.length
  while (pos <= n) {
    const nl = text.indexOf("\n", pos)
    const end = nl < 0 ? n : nl
    const line = text.slice(pos, end).trim()
    pos = nl < 0 ? n + 1 : nl + 1
    if (line.length === 0) continue
    if (!headingSeen) {
      if (HEADING_LINE_RE.test(line)) {
        headingSeen = true
        continue
      }
      if (firstNonEmpty.length === 0) firstNonEmpty = line
    } else if (!HEADING_LINE_RE.test(line)) {
      return clamp(line.replace(BULLET_RE, ""), 160)
    }
  }
  const source = headingSeen ? deriveMarkdownTitle(text) : firstNonEmpty
  const cleaned = (source.length > 0 ? source : "untitled").replace(BULLET_RE, "")
  return clamp(cleaned, 160)
}

/** 输入：文本；输出：去掉外层 markdown 代码围栏后的正文（仅当首行围栏一直闭合到末行时才剥离）。 */
function cleanMarkdown(text: string): string {
  const normalized = text.replaceAll("\r\n", "\n").trim()
  const opening = /^(`{3,})(?:markdown|md)?[ \t]*\n/i.exec(normalized)
  if (opening === null) return normalized
  const fenceLen = opening[1]?.length ?? 3
  const lines = normalized.split("\n")
  if (lines.length < 2) return normalized
  const closingRe = new RegExp(`^[ \\t]*\`{${String(fenceLen)},}[ \\t]*$`)
  if (!closingRe.test(lines[lines.length - 1] ?? "")) return normalized
  let innerOpenLen = 0
  for (let i = 1; i < lines.length - 1; i += 1) {
    const line = (lines[i] ?? "").trimStart()
    const match = /^(`{3,})(.*)$/.exec(line)
    if (match === null) continue
    const len = match[1]?.length ?? 3
    const info = (match[2] ?? "").trim()
    if (innerOpenLen === 0) {
      if (info.length === 0 && len >= fenceLen) return normalized
      innerOpenLen = len
    } else if (info.length === 0 && len >= innerOpenLen) {
      innerOpenLen = 0
    }
  }
  if (innerOpenLen !== 0) return normalized
  return lines.slice(1, -1).join("\n").trim()
}

/** 输入：Markdown 正文 + 可选标题；输出：规范 Markdown 摘要。 */
export function toMarkdownSummary(text: string, title?: string): MarkdownSummary {
  const body = cleanMarkdown(text)
  const explicit = title?.trim() ?? ""
  return {
    format: "markdown",
    title: explicit.length > 0 ? clamp(explicit, 80) : deriveMarkdownTitle(body),
    text: body,
  }
}
