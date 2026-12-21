/**
 * 缓存突变记录的解析、归并、等值判断与跌幅计算。
 *
 * 输入：storage 里的未校验 JSON 或已有突变列表。
 * 输出：校验通过的 `CacheDrop[]`、去重截断后的新列表或布尔比较结果。
 * 预期：纯函数无副作用；非法条目直接丢弃，不抛异常。
 */

import type {
  CacheDrop,
  CacheDropBodies,
  CacheDropBreak,
  CacheDropCause,
  CacheDropNode,
  CacheDropRequest,
  CacheDropSegment,
  CacheRequestKind,
} from "./cache-drops-types.ts"

/** 输入：上一轮与这一轮的命中率（0..100）；输出：跌幅（百分点），保留两位小数。 */
export function dropPercent(prevHitRate: number, hitRate: number): number {
  if (!Number.isFinite(prevHitRate) || !Number.isFinite(hitRate)) return 0
  return Math.round((prevHitRate - hitRate) * 100) / 100
}

const REQUIRED_NUMBER_KEYS = [
  "at",
  "prompt",
  "hit",
  "hitRate",
  "prevPrompt",
  "prevHit",
  "prevHitRate",
  "dropPp",
] as const

/** 输入：任意 storage 值 + 上限；输出：合法记录，非法条目直接丢弃。 */
export function parseCacheDrops(value: unknown, maxRecords: number): readonly CacheDrop[] {
  if (!Array.isArray(value)) return []
  const limit = Number.isFinite(maxRecords) ? Math.max(1, Math.floor(maxRecords)) : 1
  const drops: CacheDrop[] = []
  for (let i = value.length - 1; i >= 0 && drops.length < limit; i -= 1) {
    const drop = parseCacheDrop(value[i])
    if (drop !== undefined) drops.push(drop)
  }
  drops.reverse()
  return drops
}

/** 输入：单条原始记录；输出：合法记录或 undefined。 */
function parseCacheDrop(value: unknown): CacheDrop | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const record = value as Record<string, unknown>
  for (const key of REQUIRED_NUMBER_KEYS) {
    const item = record[key]
    if (typeof item !== "number" || !Number.isFinite(item) || item < 0) return undefined
  }
  const messageID = record["messageID"]
  const prevMessageID = record["prevMessageID"]
  const cause = record["cause"]
  if (typeof messageID !== "string" || messageID.length === 0) return undefined
  if (typeof prevMessageID !== "string" || prevMessageID.length === 0) return undefined
  if (!isCause(cause)) return undefined
  const kind = parseKind(record["kind"])
  const model = record["model"]
  const breakPoint = parseBreak(record["breakPoint"])
  const appended = parseBreak(record["appended"])
  const outline = parseOutline(record["outline"])
  const tree = parseTree(record["tree"])
  const request = parseRequest(record["request"])
  const bodies = parseCacheDropBodies(record["bodies"])
  return {
    messageID,
    at: record["at"] as number,
    ...(kind === undefined ? {} : { kind }),
    ...(typeof model === "string" && model.length > 0 ? { model } : {}),
    prevMessageID,
    prompt: record["prompt"] as number,
    hit: record["hit"] as number,
    hitRate: record["hitRate"] as number,
    prevPrompt: record["prevPrompt"] as number,
    prevHit: record["prevHit"] as number,
    prevHitRate: record["prevHitRate"] as number,
    dropPp: record["dropPp"] as number,
    cause,
    ...(breakPoint === undefined ? {} : { breakPoint }),
    ...(appended === undefined ? {} : { appended }),
    ...(outline === undefined ? {} : { outline }),
    ...(tree === undefined ? {} : { tree }),
    ...(request === undefined ? {} : { request }),
    ...(bodies === undefined ? {} : { bodies }),
  }
}

/** 输入：任意值；输出：合法归类。 */
function isCause(value: unknown): value is CacheDropCause {
  return (
    value === "system" ||
    value === "tools" ||
    value === "params" ||
    value === "history" ||
    value === "window" ||
    value === "append" ||
    value === "none" ||
    value === "unknown"
  )
}

/** 输入：任意值；输出：合法请求类型或 undefined。 */
function parseKind(value: unknown): CacheRequestKind | undefined {
  return value === "primary" ||
    value === "compaction" ||
    value === "title" ||
    value === "generate" ||
    value === "unknown"
    ? value
    : undefined
}

/** 输入：任意值；输出：合法断点或 undefined。 */
function parseBreak(value: unknown): CacheDropBreak | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const record = value as Record<string, unknown>
  const segment = record["segment"]
  const offset = record["offset"]
  const before = record["before"]
  const after = record["after"]
  if (typeof segment !== "string" || segment.length === 0) return undefined
  if (typeof offset !== "number" || !Number.isFinite(offset) || offset < 0) return undefined
  if (typeof before !== "string" || typeof after !== "string") return undefined
  return { segment, offset, before, after }
}

function parseSegmentHeader(
  item: unknown,
): { readonly record: Record<string, unknown>; readonly key: string; readonly chars: number } | undefined {
  if (typeof item !== "object" || item === null) return undefined
  const record = item as Record<string, unknown>
  const key = record["key"]
  const chars = record["chars"]
  if (typeof key !== "string" || key.length === 0) return undefined
  if (typeof chars !== "number" || !Number.isFinite(chars) || chars < 0) return undefined
  return { record, key, chars }
}

/** 输入：任意值；输出：合法轮廓或 undefined；空数组视为缺省。 */
function parseOutline(value: unknown): readonly CacheDropSegment[] | undefined {
  if (!Array.isArray(value)) return undefined
  const segments: CacheDropSegment[] = []
  for (const item of value) {
    const header = parseSegmentHeader(item)
    if (header !== undefined) segments.push({ key: header.key, chars: header.chars })
  }
  return segments.length === 0 ? undefined : segments
}

/** 输入：任意值；输出：合法结构树或 undefined；非法节点直接丢弃该分支。 */
function parseTree(value: unknown, depth = 0): readonly CacheDropNode[] | undefined {
  if (depth > 8 || !Array.isArray(value)) return undefined
  const nodes: CacheDropNode[] = []
  for (const item of value) {
    const header = parseSegmentHeader(item)
    if (header === undefined) continue
    const children = parseTree(header.record["children"], depth + 1)
    const text = header.record["text"]
    const truncated = header.record["truncated"]
    nodes.push({
      key: header.key,
      chars: header.chars,
      ...(typeof text === "string" ? { text } : {}),
      ...(typeof truncated === "boolean" ? { truncated } : {}),
      ...(children === undefined ? {} : { children }),
    })
  }
  return nodes.length === 0 ? undefined : nodes
}

/** 输入：任意值；输出：合法原始请求片段或 undefined。 */
function parseRequest(value: unknown): CacheDropRequest | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const record = value as Record<string, unknown>
  const segment = record["segment"]
  const text = record["text"]
  const truncated = record["truncated"]
  if (typeof segment !== "string" || segment.length === 0) return undefined
  if (typeof text !== "string") return undefined
  if (typeof truncated !== "boolean") return undefined
  return { segment, text, truncated }
}

/** 输入：任意值；输出：合法原文映射（body / previousBody）；全部缺失时 undefined。 */
export function parseCacheDropBodies(value: unknown): CacheDropBodies | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const record = value as Record<string, unknown>
  const textOf = (key: string): string | undefined => {
    const item = record[key]
    return typeof item === "string" && item.length > 0 ? item : undefined
  }
  const body = textOf("body")
  const previousBody = textOf("previousBody")
  const bodies: CacheDropBodies = {
    ...(body === undefined ? {} : { body }),
    ...(previousBody === undefined ? {} : { previousBody }),
  }
  return Object.keys(bodies).length === 0 ? undefined : bodies
}

/**
 * 输入：已有记录 + 新记录 + 上限。
 * 输出：按时间升序、按 messageID 去重、只留最新 maxRecords 条。
 * 预期：同一条消息重试时覆盖旧记录，不重复占额度。
 */
export function appendCacheDrop(
  existing: readonly CacheDrop[],
  drop: CacheDrop,
  maxRecords: number,
): readonly CacheDrop[] {
  const unique = new Map<string, CacheDrop>()
  for (const item of existing) unique.set(item.messageID, item)
  unique.set(drop.messageID, drop)
  const limit = Number.isFinite(maxRecords) ? Math.max(1, Math.floor(maxRecords)) : 1
  return [...unique.values()]
    .sort((left, right) => left.at - right.at || left.messageID.localeCompare(right.messageID))
    .slice(-limit)
}

function sameBreak(left?: CacheDropBreak, right?: CacheDropBreak): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return (
    left.segment === right.segment &&
    left.offset === right.offset &&
    left.before === right.before &&
    left.after === right.after
  )
}

function sameOutline(
  left?: readonly CacheDropSegment[],
  right?: readonly CacheDropSegment[],
): boolean {
  if (left === right) return true
  if (left?.length !== right?.length || left === undefined || right === undefined) return false
  return left.every((seg, i) => {
    const other = right[i]
    return other?.key === seg.key && other.chars === seg.chars
  })
}

function sameTree(
  left?: readonly CacheDropNode[],
  right?: readonly CacheDropNode[],
): boolean {
  if (left === right) return true
  if (left?.length !== right?.length || left === undefined || right === undefined) return false
  return left.every((node, i) => {
    const other = right[i]
    return (
      other?.key === node.key &&
      other.chars === node.chars &&
      other.text === node.text &&
      other.truncated === node.truncated &&
      sameTree(node.children, other.children)
    )
  })
}

function sameRequest(left?: CacheDropRequest, right?: CacheDropRequest): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return left.segment === right.segment && left.text === right.text && left.truncated === right.truncated
}

function sameBodies(left?: CacheDropBodies, right?: CacheDropBodies): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return left.body === right.body && left.previousBody === right.previousBody
}

function cacheDropEqual(left: CacheDrop, right: CacheDrop): boolean {
  return (
    left.messageID === right.messageID &&
    left.at === right.at &&
    left.kind === right.kind &&
    left.model === right.model &&
    left.prevMessageID === right.prevMessageID &&
    left.prompt === right.prompt &&
    left.hit === right.hit &&
    left.hitRate === right.hitRate &&
    left.prevPrompt === right.prevPrompt &&
    left.prevHit === right.prevHit &&
    left.prevHitRate === right.prevHitRate &&
    left.dropPp === right.dropPp &&
    left.cause === right.cause &&
    sameBreak(left.breakPoint, right.breakPoint) &&
    sameBreak(left.appended, right.appended) &&
    sameOutline(left.outline, right.outline) &&
    sameTree(left.tree, right.tree) &&
    sameRequest(left.request, right.request) &&
    sameBodies(left.bodies, right.bodies)
  )
}

/** 输入：两条记录；输出：是否完全一致；用于避免无变化时重复写盘。 */
export function cacheDropsEqual(left: readonly CacheDrop[], right: readonly CacheDrop[]): boolean {
  if (left.length !== right.length) return false
  return left.every((drop, index) => {
    const other = right[index]
    return other !== undefined && cacheDropEqual(drop, other)
  })
}
