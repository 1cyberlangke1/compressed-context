import { jsonrepair } from "jsonrepair"

import { toSummary } from "../normalize.ts"
import type { Summary } from "../schema.ts"

/**
 * 输入：候选 JSON 文本。
 * 输出：解析值；文本本身合法时直接解析。
 * 预期：多数模型输出本来就是合法 JSON，先直解析成功即返回；只有抛错才走 `jsonrepair` 修复重试，
 *       避免对合法文本多付一遍修复扫描（合法文本的修复结果与直解析一致）。
 */
function parseRepaired(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return JSON.parse(jsonrepair(text))
  }
}

function stripOuterFence(text: string, pattern: RegExp, closing: RegExp): string {
  const trimmed = text.trim()
  const opening = pattern.exec(trimmed)
  if (opening === null) return trimmed
  return trimmed.slice(opening[0].length).replace(closing, "")
}

function parseJson(text: string): unknown {
  const cleaned = stripOuterFence(text, /^```(?:json)?\s*/i, /\s*```$/)
  // 真实模型常会在 JSON 前后加一句说明；只取第一个对象范围再修复。
  const start = cleaned.indexOf("{")
  const end = cleaned.lastIndexOf("}")
  const candidate = start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned
  const parsed: unknown = parseRepaired(candidate)
  // 有些模型会把 JSON 再编码成字符串；解一层。
  return typeof parsed === "string" ? parseRepaired(parsed) : parsed
}

export function parseJsonSafe(text: string): unknown {
  try {
    return parseJson(text)
  } catch {
    return undefined
  }
}

/**
 * 输入：模型返回的 Markdown 文本。
 * 输出：优先按 JSON 解析，失败再按 Markdown 原文解析。
 * 预期：模型无视格式要求直接回 JSON 时，不把原始 JSON 当成摘要正文。
 */
function looksLikeJsonObject(text: string): boolean {
  const cleaned = stripOuterFence(text, /^```(?:json)?\s*/i, /\s*```$/).trim()
  return cleaned.startsWith("{") && cleaned.endsWith("}")
}

export function decodeMarkdownSummary(text: string): Summary | undefined {
  if (looksLikeJsonObject(text)) {
    const parsed = parseJsonSafe(text)
    if (parsed !== undefined) {
      const fromJson = toSummary(parsed, "markdown")
      if (fromJson !== undefined) return fromJson
    }
  }
  return toSummary(text, "markdown")
}

/** 输入：解析后的 JSON；输出：去掉 candidate 后的摘要值 + 原始 candidate。 */
export function splitCandidate(value: unknown): { readonly candidate: unknown; readonly summary: unknown } | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const summary: Record<string, unknown> = { ...(value as Record<string, unknown>) }
  const candidate = summary["candidate"]
  delete summary["candidate"]
  return { candidate, summary }
}

/**
 * 输入：Markdown 回复；输出：candidate + 剩余正文。
 * 预期：接受 `candidate: N`（可带标题/加粗/中文冒号），也接受模型直接返回 JSON；
 *       两种形状都解析失败才返回 undefined。
 */
function stripPairedOuterFence(text: string): string {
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

export function splitMarkdownCandidate(text: string): { readonly candidate: unknown; readonly summary: unknown } | undefined {
  const cleaned = stripPairedOuterFence(text)
  const match = /^\s*(?:#{1,6}\s*)?(?:\*\*)?candidate(?:\*\*)?\s*[:：]\s*(\d+)[ \t]*(?:\r?\n|$)/i.exec(cleaned)
  if (match !== null) {
    return { candidate: Number(match[1]), summary: cleaned.slice(match[0].length).trim() }
  }
  return looksLikeJsonObject(text) ? splitCandidate(parseJsonSafe(text)) : undefined
}
