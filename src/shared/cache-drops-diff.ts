/**
 * 两份请求报文的首个差异对比。
 *
 * 输入：上一轮与这一轮的原始请求体。
 * 输出：首个差异归类、断点摘录、当前轮廓与断点段原文（`RequestDiff`）。
 * 预期：原文相同走快路径只解析一次；否则逐顶层字段逐段对比，每个报文只解析一次；
 *       解析失败时不声称有断点。
 */

import type {
  CacheDropBreak,
  CacheDropCause,
  CacheDropNode,
  CacheDropRequest,
  CacheDropSegment,
} from "./cache-drops-types.ts"
import {
  canonicalJson,
  jsonDeepEqual,
  outlineAndTreeFromBody,
  parseJsonObject,
  requestOf,
  segmentsOfObject,
  treeFromObject,
} from "./cache-drops-json.ts"
import { EXCERPT_LEAD, EXCERPT_LENGTH, firstDiffCodePoint, sliceCodePoints } from "./cache-drops-text.ts"

/** 一次请求差异的完整结果。 */
export interface RequestDiff {
  readonly cause: CacheDropCause
  readonly breakPoint?: CacheDropBreak
  /** 只追加新内容时的尾部片段；前缀没断，但后缀变长了。 */
  readonly appended?: CacheDropBreak
  /** 当前请求的段轮廓；解析失败时为空数组。 */
  readonly outline: readonly CacheDropSegment[]
  /** 当前请求的 JSON 层级结构树。 */
  readonly tree: readonly CacheDropNode[]
  /** 断点段原文；没有断点时缺省。 */
  readonly request?: CacheDropRequest
}

/** 输入：段标识 + 两侧原文 + 偏移；输出：断点前后等长摘录。 */
function excerptOf(segment: string, prevText: string, nextText: string, offset: number): CacheDropBreak {
  const start = Math.max(0, offset - EXCERPT_LEAD)
  return {
    segment,
    offset,
    before: sliceCodePoints(prevText, start, EXCERPT_LENGTH).text,
    after: sliceCodePoints(nextText, start, EXCERPT_LENGTH).text,
  }
}

/** 输入：字段名 + 是否数组字段 + 段内下标；输出：段标识（`messages[3]` / `system`）。 */
function segmentName(key: string, array: boolean, index: number): string {
  return array ? `${key}[${index.toString()}]` : key
}

/**
 * 输入：字段名 + 是否数组字段 + 是否窗口后移。
 * 输出：缓存突变归类。
 * 预期：只按字段语义判断，不依赖厂商协议名；未知标量归为请求参数。
 */
function causeOf(key: string, array: boolean, windowShift: boolean): CacheDropCause {
  const name = key.toLowerCase()
  if (name.includes("tool")) return "tools"
  if (name.includes("system") || name.includes("instruction") || name.includes("prompt")) return "system"
  if (array) return windowShift ? "window" : "history"
  return "params"
}

/** 输入：字段值；输出：按段计的项数（数组逐元素、其余字段整体一项，与旧 `Field.items` 口径一致）。 */
function itemCount(value: unknown): number {
  return Array.isArray(value) ? value.length : 1
}

/** 输入：字段值 + 段内下标；输出：该段原始值（数组取元素、其余字段下标 0 取整体）。 */
function itemAt(value: unknown, index: number): unknown {
  return Array.isArray(value) ? value[index] : index === 0 ? value : undefined
}

/**
 * 输入：两侧顶层对象。
 * 输出：首条数组字段的首项是否是上一轮更靠后的某项（窗口后移）。
 * 预期：只在需要归类且确有数组字段差异时调用；只把首条数组字段的首项与上一轮同字段逐项比串。
 */
function isWindowShift(
  prev: Readonly<Record<string, unknown>>,
  next: Readonly<Record<string, unknown>>,
): boolean {
  let firstKey: string | undefined
  let firstValue: unknown
  for (const key of Object.keys(next)) {
    const value = next[key]
    if (Array.isArray(value)) {
      firstKey = key
      firstValue = value[0]
      break
    }
  }
  if (firstKey === undefined || firstValue === undefined) return false
  if (!Object.prototype.hasOwnProperty.call(prev, firstKey)) return false
  const before = prev[firstKey]
  if (!Array.isArray(before)) return false
  const first = canonicalJson(firstValue)
  return before.findIndex((item) => canonicalJson(item) === first) > 0
}

/** 输入：段标识 + 两侧原文；输出：新增/删除段的断点（偏移固定为 0）。 */
function edgeBreak(segment: string, before: string, after: string): CacheDropBreak {
  return {
    segment,
    offset: 0,
    before: sliceCodePoints(before, 0, EXCERPT_LENGTH).text,
    after: sliceCodePoints(after, 0, EXCERPT_LENGTH).text,
  }
}

/**
 * 输入：上一轮与这一轮的原始请求体。
 * 输出：首个差异归类、断点摘录、当前请求轮廓与断点段原文。
 * 预期：两份报文逐字相同（常见于重放/重试）时只反序列化一次并直接归为 none；
 *       否则按顶层字段逐段对比（数组逐元素），每份报文只反序列化一次；解析失败时不声称有断点。
 */
export function diffRequests(prevBody: string, nextBody: string): RequestDiff {
  // 原文完全相等：结构轮廓与树必然一致，跳过第二次解析与逐段对比。
  if (prevBody === nextBody) {
    const parsed = outlineAndTreeFromBody(prevBody)
    return { cause: "none", outline: parsed.outline, tree: parsed.tree }
  }
  const prevObj = parseJsonObject(prevBody)
  const nextObj = parseJsonObject(nextBody)
  if (prevObj === undefined || nextObj === undefined) return { cause: "none", outline: [], tree: [] }
  // 语义相等（仅键序/空白不同）：栈比较不序列化整棵报文，直接走 none。
  if (jsonDeepEqual(prevObj, nextObj)) {
    return { cause: "none", outline: segmentsOfObject(nextObj), tree: treeFromObject(nextObj) }
  }
  const outline = segmentsOfObject(nextObj)
  const tree = treeFromObject(nextObj)
  // 窗口后移只在真正归类时求值一次并缓存；逐段对比全部懒序列化（只序列化走到差异的那一段）。
  let windowShiftCache: boolean | undefined
  const windowShift = (): boolean => {
    windowShiftCache ??= isWindowShift(prevObj, nextObj)
    return windowShiftCache
  }
  let grown: { readonly key: string; readonly index: number } | undefined

  for (const key of Object.keys(nextObj)) {
    const nextValue = nextObj[key]
    const nextArray = Array.isArray(nextValue)
    if (!Object.prototype.hasOwnProperty.call(prevObj, key)) {
      const first = itemAt(nextValue, 0)
      if (first === undefined) continue
      const text = canonicalJson(first)
      const segment = segmentName(key, nextArray, 0)
      return {
        cause: causeOf(key, nextArray, windowShift()),
        breakPoint: edgeBreak(segment, "", text),
        outline,
        tree,
        request: requestOf(segment, text),
      }
    }
    const prevValue = prevObj[key]
    const prevCount = itemCount(prevValue)
    const nextCount = itemCount(nextValue)
    const limit = Math.min(prevCount, nextCount)
    for (let index = 0; index < limit; index += 1) {
      if (jsonDeepEqual(itemAt(prevValue, index), itemAt(nextValue, index))) continue
      const left = canonicalJson(itemAt(prevValue, index))
      const right = canonicalJson(itemAt(nextValue, index))
      const segment = segmentName(key, nextArray, index)
      return {
        cause: causeOf(key, nextArray, windowShift()),
        breakPoint: excerptOf(segment, left, right, firstDiffCodePoint(left, right)),
        outline,
        tree,
        request: requestOf(segment, right),
      }
    }
    if (nextCount > prevCount && grown === undefined) {
      grown = { key, index: prevCount }
    }
  }

  // 整段字段消失：按请求顺序报第一个缺失字段。
  for (const key of Object.keys(prevObj)) {
    if (Object.prototype.hasOwnProperty.call(nextObj, key)) continue
    const prevValue = prevObj[key]
    const removedRaw = itemAt(prevValue, 0)
    if (removedRaw === undefined) continue
    const removed = canonicalJson(removedRaw)
    const segment = segmentName(key, Array.isArray(prevValue), 0)
    return {
      cause: causeOf(key, Array.isArray(prevValue), false),
      breakPoint: edgeBreak(segment, removed, ""),
      outline,
      tree,
      request: requestOf(segment, removed),
    }
  }

  // 同一字段尾部被截断。
  for (const key of Object.keys(nextObj)) {
    if (!Object.prototype.hasOwnProperty.call(prevObj, key)) continue
    const prevValue = prevObj[key]
    const nextValue = nextObj[key]
    const nextCount = itemCount(nextValue)
    if (itemCount(prevValue) <= nextCount) continue
    const removedRaw = itemAt(prevValue, nextCount)
    if (removedRaw === undefined) continue
    const removed = canonicalJson(removedRaw)
    const segment = segmentName(key, Array.isArray(nextValue), nextCount)
    return {
      cause: causeOf(key, Array.isArray(nextValue), windowShift()),
      breakPoint: edgeBreak(segment, removed, ""),
      outline,
      tree,
      request: requestOf(segment, removed),
    }
  }

  if (grown !== undefined) {
    const addedRaw = itemAt(nextObj[grown.key], grown.index)
    if (addedRaw === undefined) return { cause: "append", outline, tree }
    const added = canonicalJson(addedRaw)
    return {
      cause: "append",
      outline,
      tree,
      appended: {
        segment: segmentName(grown.key, Array.isArray(nextObj[grown.key]), grown.index),
        offset: 0,
        before: "",
        after: sliceCodePoints(added, 0, EXCERPT_LENGTH).text,
      },
    }
  }
  return { cause: "none", outline, tree }
}
