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
  fieldsFromObject,
  outlineAndTreeFromBody,
  outlineOf,
  parseJsonObject,
  requestOf,
  treeFromObject,
  type Field,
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

/** 输入：字段 + 段内下标；输出：段标识（`messages[3]` / `system`）。 */
function segmentName(field: Field, index: number): string {
  return field.array ? `${field.key}[${index.toString()}]` : field.key
}

/**
 * 输入：变化的字段 + 是否窗口后移。
 * 输出：缓存突变归类。
 * 预期：只按字段语义判断，不依赖厂商协议名；未知标量归为请求参数。
 */
function causeOf(field: Field, windowShift: boolean): CacheDropCause {
  const name = field.key.toLowerCase()
  if (name.includes("tool")) return "tools"
  if (name.includes("system") || name.includes("instruction") || name.includes("prompt")) return "system"
  if (field.array) return windowShift ? "window" : "history"
  return "params"
}

/** 输入：两侧字段；输出：首条数组字段的首项是否是上一轮更靠后的某项（窗口后移）。 */
function isWindowShift(prev: readonly Field[], next: readonly Field[]): boolean {
  const field = next.find((item) => item.array)
  if (field === undefined) return false
  const first = field.items[0]
  if (first === undefined) return false
  const before = prev.find((item) => item.key === field.key)
  if (before === undefined) return false
  return before.items.findIndex((item) => item === first) > 0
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
  const prev = fieldsFromObject(prevObj)
  const next = fieldsFromObject(nextObj)
  const outline = outlineOf(next)
  const tree = treeFromObject(nextObj)
  const prevByKey = new Map(prev.map((field) => [field.key, field] as const))
  const nextByKey = new Map(next.map((field) => [field.key, field] as const))
  const windowShift = isWindowShift(prev, next)
  let grown: { readonly field: Field; readonly index: number } | undefined

  for (const field of next) {
    const before = prevByKey.get(field.key)
    if (before === undefined) {
      const first = field.items[0]
      if (first === undefined) continue
      const segment = segmentName(field, 0)
      return {
        cause: causeOf(field, windowShift),
        breakPoint: edgeBreak(segment, "", first),
        outline,
        tree,
        request: requestOf(segment, first),
      }
    }
    const limit = Math.min(before.items.length, field.items.length)
    for (let index = 0; index < limit; index += 1) {
      const left = before.items[index]
      const right = field.items[index]
      if (left === undefined || right === undefined || left === right) continue
      const segment = segmentName(field, index)
      return {
        cause: causeOf(field, windowShift),
        breakPoint: excerptOf(segment, left, right, firstDiffCodePoint(left, right)),
        outline,
        tree,
        request: requestOf(segment, right),
      }
    }
    if (field.items.length > before.items.length && grown === undefined) {
      grown = { field, index: before.items.length }
    }
  }

  // 整段字段消失：按请求顺序报第一个缺失字段。
  for (const field of prev) {
    if (nextByKey.has(field.key)) continue
    const removed = field.items[0]
    if (removed === undefined) continue
    const segment = segmentName(field, 0)
    return {
      cause: causeOf(field, false),
      breakPoint: edgeBreak(segment, removed, ""),
      outline,
      tree,
      request: requestOf(segment, removed),
    }
  }

  // 同一字段尾部被截断。
  for (const field of next) {
    const before = prevByKey.get(field.key)
    if (before === undefined || before.items.length <= field.items.length) continue
    const removed = before.items[field.items.length]
    if (removed === undefined) continue
    const segment = segmentName(field, field.items.length)
    return {
      cause: causeOf(field, windowShift),
      breakPoint: edgeBreak(segment, removed, ""),
      outline,
      tree,
      request: requestOf(segment, removed),
    }
  }

  if (grown !== undefined) {
    const added = grown.field.items[grown.index]
    if (added === undefined) return { cause: "append", outline, tree }
    return {
      cause: "append",
      outline,
      tree,
      appended: {
        segment: segmentName(grown.field, grown.index),
        offset: 0,
        before: "",
        after: sliceCodePoints(added, 0, EXCERPT_LENGTH).text,
      },
    }
  }
  return { cause: "none", outline, tree }
}
