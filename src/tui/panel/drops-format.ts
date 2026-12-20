import type { CacheDropBreak, CacheDropSegment } from "../../shared/cache-drops.ts"

/** 结构树的一个叶子：数组元素是 `[i]`，标量字段没有标签。 */
export interface OutlineLeaf {
  readonly label: string
  readonly chars: number
}

/** 结构树的一层：顶层字段名 + 它的叶子。 */
export interface OutlineGroup {
  readonly name: string
  readonly array: boolean
  readonly leaves: readonly OutlineLeaf[]
}

const OUTLINE_GROUP_RE = /^(.*)\[(\d+)\]$/

/**
 * 输入：扁平段轮廓（`messages[3]` / `system`）。
 * 输出：按字段分组的树：数组字段收起为 `messages (63)`，标量字段是单叶。
 * 预期：保持请求里的字段顺序，不合并不同字段。
 */
export function groupOutline(segments: readonly CacheDropSegment[]): readonly OutlineGroup[] {
  const groups: { name: string; array: boolean; leaves: OutlineLeaf[] }[] = []
  const byName = new Map<string, { name: string; array: boolean; leaves: OutlineLeaf[] }>()
  for (const segment of segments) {
    const match = OUTLINE_GROUP_RE.exec(segment.key)
    const name = match?.[1] ?? segment.key
    const index = match?.[2]
    const existing = byName.get(name)
    const leaf: OutlineLeaf =
      index === undefined ? { label: "", chars: segment.chars } : { label: `[${index}]`, chars: segment.chars }
    if (existing === undefined) {
      const entry = { name, array: index !== undefined, leaves: [leaf] }
      byName.set(name, entry)
      groups.push(entry)
      continue
    }
    existing.leaves.push(leaf)
  }
  return groups
}

const INDENT_CACHE: string[] = [""]

function indentOf(level: number): string {
  const cached = INDENT_CACHE[level]
  if (cached !== undefined) return cached
  const value = "  ".repeat(level)
  if (level < 64) INDENT_CACHE[level] = value
  return value
}

/**
 * 输入：可能是被截断的 JSON 文本。
 * 输出：按缩进展开的多行文本。
 * 预期：字符串里的括号/逗号不参与换行，尾部被截断也照样缩进，不要求能解析；
 *       用于旧记录那份被 `REQUEST_TEXT_MAX_CHARS` 砍过的报文预览。
 */
export function looseFormatJson(text: string): string {
  const n = text.length
  const out: string[] = []
  let line = ""
  let indent = 0
  let inString = false
  let escaped = false
  let segStart = 0
  for (let i = 0; i < n; i += 1) {
    const code = text.charCodeAt(i)
    if (inString) {
      if (escaped) escaped = false
      else if (code === 0x5c) escaped = true
      else if (code === 0x22) inString = false
      continue
    }
    if (code === 0x22) {
      inString = true
      continue
    }
    if (code === 0x7b || code === 0x5b) {
      line += text.slice(segStart, i + 1)
      out.push(line)
      indent += 1
      line = indentOf(indent)
      segStart = i + 1
      continue
    }
    if (code === 0x7d || code === 0x5d) {
      if (i > segStart) line += text.slice(segStart, i)
      if (line.trim().length > 0) out.push(line)
      indent = indent > 0 ? indent - 1 : 0
      line = `${indentOf(indent)}${text[i] ?? ""}`
      segStart = i + 1
      continue
    }
    if (code === 0x2c) {
      line += text.slice(segStart, i + 1)
      out.push(line)
      line = indentOf(indent)
      segStart = i + 1
      continue
    }
    if (code === 0x3a) {
      line += `${text.slice(segStart, i)}: `
      segStart = i + 1
    }
  }
  if (segStart < n) line += text.slice(segStart)
  if (line.trim().length > 0) out.push(line)
  return out.join("\n")
}

/**
 * 输入：任意 JSON 值。
 * 输出：两空格缩进后的行；字符串按原文显示。
 * 预期：字符串里即使套着 JSON 也不再解析（例如 `arguments`），避免改动用户原始数据。
 */
export function prettyValueLines(value: unknown): readonly string[] {
  if (typeof value === "string") return value.split(/\r?\n/)
  if (value === undefined) return ["undefined"]
  try {
    return JSON.stringify(value, null, 2).split(/\r?\n/)
  } catch {
    return ["(unserializable)"]
  }
}

/**
 * 输入：任意 JSON 文本；输出：两空格缩进后的行。
 * 预期：能解析时按值格式化；解析失败（例如被截断）时退回宽松格式化，仍然逐行展开。
 */
export function prettyJsonLines(text: string | undefined): readonly string[] {
  if (text === undefined) return []
  try {
    return prettyValueLines(JSON.parse(text) as unknown)
  } catch {
    return looseFormatJson(text).split(/\r?\n/)
  }
}

/** 输入：断点；输出：`system[0] +41` 这样的定位文本；无断点时为空串。 */
export function segmentLabel(breakPoint: CacheDropBreak | undefined): string {
  if (breakPoint === undefined) return ""
  return breakPoint.offset > 0 ? `${breakPoint.segment} +${breakPoint.offset.toString()}` : breakPoint.segment
}

/**
 * 输入：断点；输出：三段字母前缀 + 下标（`mes[62]`、`sys`）。
 * 预期：侧栏很窄时只省略后面的部分，不挤压时间/跌幅/类型列。
 */
export function shortSegment(breakPoint: CacheDropBreak | undefined): string {
  if (breakPoint === undefined) return ""
  const match = OUTLINE_GROUP_RE.exec(breakPoint.segment)
  const base = match?.[1] ?? breakPoint.segment
  const index = match?.[2]
  const short = Array.from(base).slice(0, 3).join("")
  return index === undefined ? short : `${short}[${index}]`
}

/** 输入：毫秒时间戳；输出：`HH:MM`。预期：只显示本地时钟，跨天信息由面板顺序承担。 */
export function timeLabel(at: number): string {
  if (!Number.isFinite(at)) return "--:--"
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return "--:--"
  return `${date.getHours().toString().padStart(2, "0")}:${date.getMinutes().toString().padStart(2, "0")}`
}

/** 两侧原文按公共前后缀拆开；中间不同的一段分别高亮。 */
export interface ExcerptSplit {
  readonly prefix: string
  readonly was: string
  readonly now: string
  readonly suffix: string
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/**
 * 输入：断点里的 before/after 摘录。
 * 输出：公共前缀、两段差异、公共后缀。
 * 预期：按 Unicode 码点比较，emoji 不会被拆成两半。
 */
export function splitExcerpt(breakPoint: CacheDropBreak): ExcerptSplit {
  const before = breakPoint.before
  const after = breakPoint.after
  const bLen = before.length
  const aLen = after.length
  const minLen = bLen < aLen ? bLen : aLen
  let prefix = 0
  while (prefix < minLen && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix += 1
  if (prefix > 0 && prefix < minLen && isHighSurrogate(before.charCodeAt(prefix - 1))) {
    if (isLowSurrogate(before.charCodeAt(prefix)) || isLowSurrogate(after.charCodeAt(prefix))) {
      prefix -= 1
    }
  }
  let suffix = 0
  const maxSuffix = minLen - prefix
  while (
    suffix < maxSuffix &&
    before.charCodeAt(bLen - 1 - suffix) === after.charCodeAt(aLen - 1 - suffix)
  ) {
    suffix += 1
  }
  if (suffix > 0) {
    const bStart = bLen - suffix
    const aStart = aLen - suffix
    if (
      isLowSurrogate(before.charCodeAt(bStart)) &&
      ((bStart > prefix && isHighSurrogate(before.charCodeAt(bStart - 1))) ||
        (aStart > prefix && isHighSurrogate(after.charCodeAt(aStart - 1))))
    ) {
      suffix -= 1
    }
  }
  return {
    prefix: before.slice(0, prefix),
    was: before.slice(prefix, bLen - suffix),
    now: after.slice(prefix, aLen - suffix),
    suffix: before.slice(bLen - suffix),
  }
}
