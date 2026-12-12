import { jsonrepair } from "jsonrepair"

import { toSummary } from "../normalize.ts"
import type { Summary } from "../schema.ts"

function parseJson(text: string): unknown {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
  // 真实模型常会在 JSON 前后加一句说明；只取第一个对象范围再修复。
  const start = cleaned.indexOf("{")
  const end = cleaned.lastIndexOf("}")
  const candidate = start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned
  const parsed: unknown = JSON.parse(jsonrepair(candidate))
  // 有些模型会把 JSON 再编码成字符串；解一层。
  return typeof parsed === "string" ? JSON.parse(jsonrepair(parsed)) : parsed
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
export function decodeMarkdownSummary(text: string): Summary | undefined {
  const parsed = parseJsonSafe(text)
  if (parsed !== undefined) {
    const fromJson = toSummary(parsed, "markdown")
    if (fromJson !== undefined) return fromJson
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
export function splitMarkdownCandidate(text: string): { readonly candidate: unknown; readonly summary: unknown } | undefined {
  const match = /^\s*(?:#{1,6}\s*)?(?:\*\*)?candidate(?:\*\*)?\s*[:：]\s*(\d+)\s*$/im.exec(text)
  if (match !== null) {
    return { candidate: Number(match[1]), summary: text.replace(match[0], "").trim() }
  }
  return splitCandidate(parseJsonSafe(text))
}
