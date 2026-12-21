/**
 * 请求报文的 JSON 结构提取。
 *
 * 输入：原始请求体字符串或已解析的 JSON 值。
 * 输出：结构树、段轮廓、段原文与路径取值；解析失败时为空集合或 undefined。
 * 预期：每份报文只反序列化一次；键序规范化，避免序列化差异误判为前缀断点。
 */

import {
  NODE_TEXT_MAX_CHARS,
  REQUEST_TEXT_MAX_CHARS,
  TREE_MAX_DEPTH,
  TREE_MAX_NODES,
  TREE_TEXT_BUDGET,
  type CacheDropNode,
  type CacheDropRequest,
  type CacheDropSegment,
} from "./cache-drops-types.ts"
import { codePointLength, sliceCodePoints } from "./cache-drops-text.ts"

/** 输入：原始请求体；输出：顶层 JSON 对象，不是对象或解析失败时 undefined。 */
export function parseJsonObject(body: string): Record<string, unknown> | undefined {
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    return undefined
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/**
 * 输入：任意 JSON 值。
 * 输出：键按字典序排列的规范字符串。
 * 预期：同一对象不同键顺序得到同一字符串，避免把序列化差异误判成前缀断点。
 */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null"
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) {
    const n = value.length
    if (n === 0) return "[]"
    let out = `[${canonicalJson(value[0])}`
    for (let i = 1; i < n; i += 1) out += `,${canonicalJson(value[i])}`
    return `${out}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  const n = keys.length
  if (n === 0) return "{}"
  if (n > 1) keys.sort()
  let key = keys[0] ?? ""
  let out = `{${JSON.stringify(key)}:${canonicalJson(record[key])}`
  for (let i = 1; i < n; i += 1) {
    key = keys[i] ?? ""
    out += `,${JSON.stringify(key)}:${canonicalJson(record[key])}`
  }
  return `${out}}`
}

/**
 * 输入：原始字符串。
 * 输出：`codePointLength(JSON.stringify(text))` 的精确码点数。
 * 预期：无控制字符、引号、反斜杠与代理对的普通 BMP 字符串直接返回 `text.length + 2`，避免 `JSON.stringify` 临时分配。
 */
function jsonStringCodePointLength(text: string): number {
  const n = text.length
  for (let i = 0; i < n; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || code === 0x22 || code === 0x5c || (code >= 0xd800 && code <= 0xdfff)) {
      return codePointLength(JSON.stringify(text))
    }
  }
  return n + 2
}

/**
 * 输入：任意 JSON 值 + 当前层级 + 剩余节点预算 + 剩余原文预算。
 * 输出：该值规范 JSON 的码点数 + 子节点（若有）+ 叶子才需要的规范原文。
 * 预期：单趟自底向上构建——子节点的 `chars` 直接累加成父节点的规范长度，
 *       不再逐层重复 `canonicalJson` 整棵子树；只有成为叶子的节点才物化规范原文，
 *       预算截断后未访问的兄弟子树只用 `canonicalJsonChars` 累加计量，不物化字符串。
 *       节点预算与原文预算的扣减顺序仍与旧实现相同的先序语义。
 */
function buildValue(
  value: unknown,
  depth: number,
  budget: { left: number },
  textBudget: { left: number },
): {
  readonly chars: number
  readonly children?: readonly CacheDropNode[]
  readonly canonical?: string
} {
  const container =
    Array.isArray(value) || (typeof value === "object" && value !== null)
  if (!container || depth >= TREE_MAX_DEPTH) {
    const canonical = canonicalJson(value)
    return { chars: codePointLength(canonical), canonical }
  }
  const isArray = Array.isArray(value)
  const keys: readonly string[] | undefined = isArray ? undefined : Object.keys(value)
  const record: Record<string, unknown> | undefined = isArray ? undefined : (value as Record<string, unknown>)
  const count = isArray ? value.length : (keys?.length ?? 0)
  // 规范 JSON 长度：括号 2 + 条目本身 + 条目间逗号；对象条目还要 `JSON.stringify(键)` 与冒号。
  let chars = 2
  const nodes: CacheDropNode[] = []
  for (let index = 0; index < count; index += 1) {
    const objKey = isArray ? "" : (keys?.[index] ?? "")
    const item: unknown = isArray ? value[index] : record?.[objKey]
    const keyChars = isArray ? 0 : jsonStringCodePointLength(objKey) + 1
    if (index > 0) chars += 1
    chars += keyChars
    if (budget.left <= 0) {
      chars += canonicalJsonChars(item)
      continue
    }
    const key = isArray ? `[${index.toString()}]` : objKey
    budget.left -= 1
    const child = buildValue(item, depth + 1, budget, textBudget)
    chars += child.chars
    if (child.children !== undefined) {
      nodes.push({ key, chars: child.chars, children: child.children })
      continue
    }
    const full = child.canonical ?? canonicalJson(item)
    const text = leafTextFromJson(full, child.chars, textBudget)
    nodes.push({
      key,
      chars: child.chars,
      ...(text === undefined ? {} : { text: text.text, truncated: text.truncated }),
    })
  }
  if (nodes.length === 0) {
    const canonical = canonicalJson(value)
    return { chars: codePointLength(canonical), canonical }
  }
  return { chars, children: nodes }
}

/**
 * 输入：任意 JSON 值（已解析值）。
 * 输出：该值规范 JSON 的码点数，与 `codePointLength(canonicalJson(v))` 严格一致。
 * 预期：数值累加不物化整棵规范字符串，避免逐层拼接的分配。
 */
function canonicalJsonChars(value: unknown): number {
  if (typeof value === "string") return jsonStringCodePointLength(value)
  if (value === null || typeof value !== "object") {
    return codePointLength(value === undefined ? "null" : JSON.stringify(value))
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return 2
    let total = 2 + (value.length - 1)
    for (const item of value) total += canonicalJsonChars(item)
    return total
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length === 0) return 2
  let total = 2 + (keys.length - 1)
  for (const key of keys) total += jsonStringCodePointLength(key) + 1 + canonicalJsonChars(record[key])
  return total
}

/**
 * 输入：两个已解析 JSON 值。
 * 输出：是否语义相等（对象键序无关，与 `canonicalJson` 相等的充要条件）。
 * 预期：显式栈迭代比较，不分配规范字符串；标量走 `===`（与序列化口径一致）。
 */
export function jsonDeepEqual(a: unknown, b: unknown): boolean {
  const leftStack: unknown[] = [a]
  const rightStack: unknown[] = [b]
  while (leftStack.length > 0) {
    const left = leftStack.pop()
    const right = rightStack.pop()
    if (left === right) continue
    if (typeof left !== typeof right || left === null || right === null || typeof left !== "object") return false
    if (Array.isArray(left) || Array.isArray(right)) {
      if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
      for (let index = 0; index < left.length; index += 1) {
        leftStack.push(left[index])
        rightStack.push(right[index])
      }
      continue
    }
    const leftRecord = left as Record<string, unknown>
    const rightRecord = right as Record<string, unknown>
    const leftKeys = Object.keys(leftRecord)
    if (leftKeys.length !== Object.keys(rightRecord).length) return false
    for (const key of leftKeys) {
      if (!Object.prototype.hasOwnProperty.call(rightRecord, key)) return false
      leftStack.push(leftRecord[key])
      rightStack.push(rightRecord[key])
    }
  }
  return true
}

/**
 * 输入：已解析的顶层 JSON 对象。
 * 输出：按顶层字段出现顺序拆开的段轮廓（段标识 + 码点数）。
 * 预期：与逐段物化规范原文再计长逐项一致，但只做数值累加不物化段原文。
 */
export function segmentsOfObject(record: Record<string, unknown>): readonly CacheDropSegment[] {
  const segments: CacheDropSegment[] = []
  for (const [key, item] of Object.entries(record)) {
    if (!Array.isArray(item)) {
      segments.push({ key, chars: canonicalJsonChars(item) })
      continue
    }
    item.forEach((entry, index) => {
      segments.push({ key: `${key}[${index.toString()}]`, chars: canonicalJsonChars(entry) })
    })
  }
  return segments
}

/** 输入：已规范化的 JSON 文本 + 码点数 + 剩余原文预算；输出：截断后的原文；预算用完时 undefined。 */
function leafTextFromJson(
  full: string,
  totalChars: number,
  budget: { left: number },
): { text: string; truncated: boolean } | undefined {
  if (budget.left <= 0) return undefined
  const size = Math.min(totalChars, NODE_TEXT_MAX_CHARS, budget.left)
  budget.left -= size
  const sliced = sliceCodePoints(full, 0, size)
  return { text: sliced.text, truncated: size < totalChars }
}

/** 输入：已解析的 JSON 顶层对象；输出：结构树。 */
export function treeFromObject(record: Record<string, unknown>): readonly CacheDropNode[] {
  return buildValue(record, 0, { left: TREE_MAX_NODES }, { left: TREE_TEXT_BUDGET }).children ?? []
}

/** 输入：原始请求体；输出：按 JSON 层级展开的结构树；解析失败时为空数组。 */
export function treeFromBody(body: string): readonly CacheDropNode[] {
  const record = parseJsonObject(body)
  return record === undefined ? [] : treeFromObject(record)
}


/** 输入：段标识 + 原文；输出：截断后的原始请求片段。 */
export function requestOf(segment: string, text: string): CacheDropRequest {
  const sliced = sliceCodePoints(text, 0, REQUEST_TEXT_MAX_CHARS)
  return {
    segment,
    text: sliced.text,
    truncated: sliced.truncated,
  }
}

/**
 * 输入：原始请求体。
 * 输出：单次 `JSON.parse` 同时生成的结构轮廓与结构树。
 * 预期：供对比路径降级回退使用，避免同一报文重复反序列化。
 */
export function outlineAndTreeFromBody(body: string): {
  readonly outline: readonly CacheDropSegment[]
  readonly tree: readonly CacheDropNode[]
} {
  const record = parseJsonObject(body)
  if (record === undefined) return { outline: [], tree: [] }
  return {
    outline: segmentsOfObject(record),
    tree: treeFromObject(record),
  }
}

/** 输入：整段原始请求；输出：可直接展示的请求片段；用于没有断点的 unknown 记录。 */
export function requestPreview(body: string, segment = "request"): CacheDropRequest {
  return requestOf(segment, body)
}

/**
 * 输入：原始请求体 + 段标识（`system` / `messages[7]`）。
 * 输出：该段的规范 JSON；找不到段或报文不是 JSON 时返回 undefined。
 * 预期：对比视图拿两份同一段标识的原文做行级差异。
 */
export function segmentTextOf(body: string, segment: string): string | undefined {
  const record = parseJsonObject(body)
  if (record === undefined) return undefined
  if (Object.prototype.hasOwnProperty.call(record, segment)) {
    return canonicalJson(record[segment])
  }
  const match = /^(.*)\[(\d+)\]$/.exec(segment)
  const key = match === null ? segment : (match[1] ?? "")
  const index = match === null ? undefined : Number(match[2])
  if (!Object.prototype.hasOwnProperty.call(record, key)) return undefined
  const value = record[key]
  if (Array.isArray(value)) {
    const targetIndex = index ?? 0
    if (targetIndex < 0 || targetIndex >= value.length) return undefined
    return canonicalJson(value[targetIndex])
  }
  if (index !== undefined && index !== 0) return undefined
  return canonicalJson(value)
}

/**
 * 输入：JSON 值 + 键路径（对象用字段名，数组用 `[i]`）。
 * 输出：路径命中的值与是否找到。
 * 预期：任何一段缺失都返回未找到，不抛异常。
 */
export function valueAtPath(
  root: unknown,
  path: readonly string[],
): { readonly ok: boolean; readonly value?: unknown } {
  let current: unknown = root
  for (const key of path) {
    if (Array.isArray(current)) {
      const match = /^\[(\d+)\]$/.exec(key)
      const index = match === null ? Number.NaN : Number(match[1])
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return { ok: false }
      current = current[index]
      continue
    }
    if (typeof current === "object" && current !== null) {
      const record = current as Record<string, unknown>
      if (!Object.prototype.hasOwnProperty.call(record, key)) return { ok: false }
      current = record[key]
      continue
    }
    return { ok: false }
  }
  return { ok: true, value: current }
}
