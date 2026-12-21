/**
 * `transcript-db` 文本抽取、查询净化、FTS5/LIKE 语句构建与命中转换工具。
 */

import type { StoredMessage, StoredPart } from "./transcript-format.ts"

/** 单条检索命中结果。 */
export interface TranscriptSearchHit {
  readonly sessionID: string
  readonly blockID: string
  readonly msgIndex: number
  readonly msgID?: string
  readonly role: string
  readonly snippet: string
  readonly score: number
}

/** 完整序列化（不截断入库），仅防范循环引用或不可序列化值。 */
function safeFullJson(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value)
  } catch {
    return safeJsonSnippet(value, Number.MAX_SAFE_INTEGER)
  }
}

/** 输入：单条 StoredPart；输出：完整无截断的全文检索文本。 */
function partPlainText(part: StoredPart): string {
  if (part.type === "text" && typeof part.text === "string") return part.text
  if (part.type === "tool-call") {
    const name = part.name ?? "tool"
    const input = part.input === undefined ? "" : safeFullJson(part.input)
    return `[tool:${name}] ${input}`
  }
  if (part.type === "tool-result") {
    const name = part.name ?? "tool"
    const result = part.result === undefined ? "" : safeFullJson(part.result)
    return `[result:${name}] ${result}`
  }
  if (part.type === "media") {
    return `[media:${part.filename ?? part.media?.source.mediaType ?? "attachment"}]`
  }
  return ""
}

const SNIPPET_DONE = new Error("SNIPPET_DONE")

function safeJsonSnippet(value: unknown, maxLen: number): string {
  if (maxLen <= 0) return ""
  if (typeof value === "string") {
    return value.length > maxLen ? value.slice(0, maxLen) : value
  }
  let out = ""
  const append = (chunk: string): void => {
    out += chunk
    if (out.length >= maxLen) {
      throw SNIPPET_DONE
    }
  }
  const seen = new Set<object>()
  const write = (current: unknown): void => {
    if (current === null) {
      append("null")
      return
    }
    const kind = typeof current
    if (kind === "string" || kind === "number" || kind === "boolean") {
      append(JSON.stringify(current))
      return
    }
    if (kind !== "object" || current === undefined) {
      append("null")
      return
    }
    const obj = current
    if (seen.has(obj)) {
      throw new Error("circular")
    }
    const toJson = (obj as { readonly toJSON?: unknown }).toJSON
    if (typeof toJson === "function") {
      seen.add(obj)
      write((toJson as () => unknown).call(obj))
      seen.delete(obj)
      return
    }
    seen.add(obj)
    if (Array.isArray(obj)) {
      append("[")
      for (let i = 0; i < obj.length; i += 1) {
        if (i > 0) append(",")
        write(obj[i])
      }
      append("]")
    } else {
      append("{")
      const entries = Object.entries(obj as Record<string, unknown>)
      let wrote = false
      for (const [k, v] of entries) {
        if (v === undefined || typeof v === "function" || typeof v === "symbol") continue
        if (wrote) append(",")
        wrote = true
        append(`${JSON.stringify(k)}:`)
        write(v)
      }
      append("}")
    }
    seen.delete(obj)
  }
  try {
    write(value)
    return out
  } catch (error) {
    if (error === SNIPPET_DONE) {
      return out.length > maxLen ? out.slice(0, maxLen) : out
    }
    return ""
  }
}

/** 输入：StoredMessage；输出：用于 FTS5 建索引的纯文本。 */
export function extractMessagePlainText(message: StoredMessage): string {
  const parts: string[] = []
  for (const part of message.content) {
    const text = partPlainText(part).replaceAll("\0", "").trim()
    if (text.length > 0) parts.push(text)
  }
  return parts.join("\n")
}

/** 输入：纯文本 + 查询词列表；输出：带最早命中上下文的紧凑片段。 */
export function buildSnippet(text: string, terms: readonly string[], maxChars = 220): string {
  const clean = text.replace(/\s+/g, " ").trim()
  if (clean.length <= maxChars) return clean
  const lower = clean.toLowerCase()
  let idx = -1
  for (const term of terms) {
    const needle = term.trim().toLowerCase()
    if (needle.length === 0) continue
    const hit = lower.indexOf(needle)
    if (hit >= 0 && (idx < 0 || hit < idx)) idx = hit
  }
  if (idx < 0) return `${clean.slice(0, maxChars)}…`
  const start = Math.max(0, idx - 60)
  const end = Math.min(clean.length, start + maxChars)
  const prefix = start > 0 ? "…" : ""
  const suffix = end < clean.length ? "…" : ""
  return `${prefix}${clean.slice(start, end)}${suffix}`
}

const MAX_QUERY_CODEPOINTS = 512

/** 清理查询词：移除 NUL 字节并截断超长输入，防止 SQLite C 字符串截断或慢查询。 */
function sanitizeQuery(raw: string): string {
  const cleaned = raw.replaceAll("\0", "").trim()
  if (cleaned.length === 0) return ""
  const chars = Array.from(cleaned)
  return chars.length > MAX_QUERY_CODEPOINTS ? chars.slice(0, MAX_QUERY_CODEPOINTS).join("") : cleaned
}

/** 输入：已清理的用户查询词；输出：按空白拆分后的非空词列表。 */
function splitQueryTerms(clean: string): string[] {
  return clean.split(/\s+/).filter((token) => token.length > 0)
}

/** 输入：查询词列表；输出：每个词独立引号转义的 FTS5 AND 表达式（免疫操作符注入）。 */
export function buildFts5Query(terms: readonly string[]): string {
  return terms.map((token) => `"${token.replaceAll('"', '""')}"`).join(" ")
}

/** 输入：查询词列表；输出：是否每个词都满足 FTS5 trigram 至少 3 个码点的要求。 */
export function canUseFts5Trigram(terms: readonly string[]): boolean {
  return terms.length > 0 && terms.every((token) => Array.from(token).length >= 3)
}

/** 输入：用户输入查询词；输出：转义后的 LIKE 模糊匹配模式。 */
export function escapeLikePattern(raw: string): string {
  return `%${raw.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`
}

/** 输入：查询词列表与可选 block 过滤；输出：按词 AND 拼接的 LIKE WHERE 子句列表。 */
export function buildLikeClauses(terms: readonly string[], blockKey: string | undefined): readonly string[] {
  const clauses = ["session_id = ?"]
  if (blockKey !== undefined) clauses.push("block_id = ?")
  clauses.push(...terms.map(() => "plain_text LIKE ? ESCAPE '\\'"))
  return clauses
}

export function clampFiniteInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const base = value !== undefined && Number.isFinite(value) ? Math.floor(value) : fallback
  return Math.min(max, Math.max(min, base))
}

export function parseSearchScope(
  query: string,
  blockID?: string,
): { readonly terms: string[]; readonly blockKey: string | undefined } | undefined {
  const trimmed = sanitizeQuery(query)
  if (trimmed.length === 0) return undefined
  const rawBlock = blockID?.trim()
  return {
    terms: splitQueryTerms(trimmed),
    blockKey: rawBlock !== undefined && rawBlock.length > 0 ? rawBlock : undefined,
  }
}

export function toSearchHit(
  row: {
    readonly session_id: string
    readonly block_id: string
    readonly msg_index: number
    readonly msg_id: string | null
    readonly role: string
  },
  snippet: string,
  score: number,
): TranscriptSearchHit {
  return {
    sessionID: row.session_id,
    blockID: row.block_id,
    msgIndex: row.msg_index,
    ...(typeof row.msg_id === "string" && row.msg_id.length > 0 ? { msgID: row.msg_id } : {}),
    role: row.role,
    snippet,
    score,
  }
}
