/**
 * 缓存突变的跨进程载体与纯逻辑。
 *
 * 服务端在 `http.request` 抓下发给上游的原始请求体，在该请求的 usage 已知后
 * 与上一条样本比较：命中率跌幅达到阈值时，记录断点所在段、段内偏移、两侧原文、
 * 请求结构轮廓与断点段的原始文本。本模块只放纯函数：切段、找首个差异、摘录、
 * 解析、裁剪，方便单测。
 */

export {
  appendCacheDrop,
  cacheDropsEqual,
  dropPercent,
  parseCacheDropBodies,
  parseCacheDrops,
} from "./cache-drops-parse.ts"

/** 触发这次请求的用途；与宿主的 `SessionRequestKind` 对齐。 */
export type CacheRequestKind = "primary" | "compaction" | "title" | "generate" | "unknown"

/** 断点归类；`append`/`none` 表示前缀没有变，掉缓存与本地报文无关。 */
export type CacheDropCause =
  | "system"
  | "tools"
  | "params"
  | "history"
  | "window"
  | "append"
  | "none"
  | "unknown"

/** 首个差异的位置与两侧原文。 */
export interface CacheDropBreak {
  /** 段标识：顶层标量是字段名（`system`），数组是 `字段名[下标]`（`messages[7]`）。 */
  readonly segment: string
  /** 段内字符偏移（按 Unicode 码点计）。 */
  readonly offset: number
  /** 上一轮断点附近的原文。 */
  readonly before: string
  /** 这一轮断点附近的原文。 */
  readonly after: string
}

/** 请求结构里的一段；只存标识与字符数，便于在面板里展示「原始请求」的骨架。 */
export interface CacheDropSegment {
  readonly key: string
  readonly chars: number
}

/** 断点所在段的原始文本；超出上限时截断并标记。 */
export interface CacheDropRequest {
  readonly segment: string
  readonly text: string
  readonly truncated: boolean
}

/**
 * 每条突变记录保存的完整请求原文。
 * 旧记录没有这两个字段，面板退回截断的 `request` / `tree`。
 * 完整报文不截断；记录随 `appendCacheDrop` 的 maxRecords 一起 LRU 淘汰。
 */
export interface CacheDropBodies {
  /** 当前请求的完整报文。 */
  readonly body?: string
  /** 上一条请求的完整报文。 */
  readonly previousBody?: string
}

/** 一条缓存突变记录。 */
export interface CacheDrop {
  /** 本条样本 ID；primary 是 assistant messageID，其它请求是 `kind:时间`。 */
  readonly messageID: string
  readonly at: number
  /** 请求用途；旧记录没有这个字段。 */
  readonly kind?: CacheRequestKind
  readonly model?: string
  readonly prevMessageID: string
  readonly prompt: number
  readonly hit: number
  readonly hitRate: number
  readonly prevPrompt: number
  readonly prevHit: number
  readonly prevHitRate: number
  /** 命中率跌幅，单位是百分点。 */
  readonly dropPp: number
  readonly cause: CacheDropCause
  readonly breakPoint?: CacheDropBreak
  /** 只追加时新增的尾部段；用于面板展示后缀变化。 */
  readonly appended?: CacheDropBreak
  /** 当前请求的结构轮廓。 */
  readonly outline?: readonly CacheDropSegment[]
  /** 当前请求的 JSON 层级结构树；旧记录没有。 */
  readonly tree?: readonly CacheDropNode[]
  /** 断点段的原始文本（截断）。 */
  readonly request?: CacheDropRequest
  /** 完整请求原文；随记录一起按 maxRecords LRU 淘汰。 */
  readonly bodies?: CacheDropBodies
}

/**
 * 请求体的一个顶层字段。
 * 数组按元素拆成多段（`messages[3]`），其余字段整体一段（`system` / `temperature`）。
 */
interface Field {
  readonly key: string
  readonly array: boolean
  readonly items: readonly string[]
}

/** 请求结构树的一个节点；只存键名、字符数、可选子节点和叶子的少量原文。 */
export interface CacheDropNode {
  readonly key: string
  readonly chars: number
  /** 叶子节点的原文（截断）；对象/数组节点没有。 */
  readonly text?: string
  /** `text` 是否是截断后的。 */
  readonly truncated?: boolean
  readonly children?: readonly CacheDropNode[]
}

/** 树最多保留的节点数，防止超大请求把记录撑爆。 */
export const TREE_MAX_NODES = 200
/** 树最多展开的 JSON 层级。 */
export const TREE_MAX_DEPTH = 4
/** 单个叶子最多存多少字符的原文。 */
export const NODE_TEXT_MAX_CHARS = 600
/** 整棵树最多存多少字符的叶子原文。 */
export const TREE_TEXT_BUDGET = 8_000

/** 摘录在断点前保留的码点数。 */
const EXCERPT_LEAD = 40
/** 摘录总长（码点）。 */
const EXCERPT_LENGTH = 96
/** 原始请求片段最多存这么多码点，避免 100 条记录撑爆 storage。 */
export const REQUEST_TEXT_MAX_CHARS = 2_400

/**
 * 输入：文本。
 * 输出：Unicode 码点长度（与 `Array.from(text).length` 等价，零数组分配）。
 */
function codePointLength(text: string): number {
  const n = text.length
  let count = 0
  for (let i = 0; i < n; i += 1) {
    const unit = text.charCodeAt(i)
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < n) {
      const low = text.charCodeAt(i + 1)
      if (low >= 0xdc00 && low <= 0xdfff) i += 1
    }
    count += 1
  }
  return count
}

/**
 * 输入：文本 + 起始码点下标 + 最大截取码点数。
 * 输出：截取后的子串 + 原文是否超过截取终点。
 * 预期：语义与 `Array.from(text).slice(start, start + limit).join("")` 完全一致，零临时数组分配。
 */
function sliceCodePoints(
  text: string,
  startCp: number,
  limitCp: number,
): { readonly text: string; readonly truncated: boolean } {
  const n = text.length
  if (limitCp <= 0 || n === 0) return { text: "", truncated: n > 0 && startCp === 0 }
  let cp = 0
  let startIdx = n
  let endIdx = n
  const endCp = startCp + limitCp
  for (let i = 0; i < n; ) {
    if (cp === startCp) startIdx = i
    if (cp === endCp) {
      endIdx = i
      return { text: text.slice(startIdx, endIdx), truncated: true }
    }
    const unit = text.charCodeAt(i)
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < n) {
      const low = text.charCodeAt(i + 1)
      i += low >= 0xdc00 && low <= 0xdfff ? 2 : 1
    } else {
      i += 1
    }
    cp += 1
  }
  if (cp <= startCp) return { text: "", truncated: false }
  return { text: text.slice(startIdx, endIdx), truncated: false }
}

/**
 * 输入：两段文本。
 * 输出：首个不同 Unicode 码点的下标；完全相同返回较短者的码点长度。
 * 预期：零数组分配，按 UTF-16 同步步进。
 */
function firstDiffCodePoint(left: string, right: string): number {
  const leftLen = left.length
  const rightLen = right.length
  let li = 0
  let ri = 0
  let cp = 0
  while (li < leftLen && ri < rightLen) {
    const lu = left.charCodeAt(li)
    const ru = right.charCodeAt(ri)
    let lc = lu
    let lStep = 1
    if (lu >= 0xd800 && lu <= 0xdbff && li + 1 < leftLen) {
      const low = left.charCodeAt(li + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        lc = ((lu - 0xd800) << 10) + (low - 0xdc00) + 0x10000
        lStep = 2
      }
    }
    let rc = ru
    let rStep = 1
    if (ru >= 0xd800 && ru <= 0xdbff && ri + 1 < rightLen) {
      const low = right.charCodeAt(ri + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        rc = ((ru - 0xd800) << 10) + (low - 0xdc00) + 0x10000
        rStep = 2
      }
    }
    if (lc !== rc) return cp
    li += lStep
    ri += rStep
    cp += 1
  }
  return cp
}

/** 输入：原始请求体；输出：顶层 JSON 对象，不是对象或解析失败时 undefined。 */
function parseJsonObject(body: string): Record<string, unknown> | undefined {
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
 * 输入：任意 JSON 值 + 当前层级 + 剩余节点预算 + 剩余原文预算。
 * 输出：这一层的子节点；没有子节点时返回 undefined。
 * 预期：按 JSON 实际嵌套层级生成，数组元素键是 `[i]`，对象用字段名；
 *       叶子存一份截断原文，供弹窗里点开查看；每个节点只序列化一次。
 */
function childNodes(
  value: unknown,
  depth: number,
  budget: { left: number },
  textBudget: { left: number },
): readonly CacheDropNode[] | undefined {
  if (depth >= TREE_MAX_DEPTH || budget.left <= 0) return undefined
  const entries: readonly (readonly [string, unknown])[] = Array.isArray(value)
    ? value.map((item, index) => [`[${index.toString()}]`, item] as const)
    : typeof value === "object" && value !== null
      ? Object.entries(value as Record<string, unknown>)
      : []
  if (entries.length === 0) return undefined
  const nodes: CacheDropNode[] = []
  for (const [key, item] of entries) {
    if (budget.left <= 0) break
    budget.left -= 1
    const children = childNodes(item, depth + 1, budget, textBudget)
    const full = canonicalJson(item)
    const chars = codePointLength(full)
    if (children !== undefined) {
      nodes.push({ key, chars, children })
      continue
    }
    const text = leafTextFromJson(full, chars, textBudget)
    nodes.push({
      key,
      chars,
      ...(text === undefined ? {} : { text: text.text, truncated: text.truncated }),
    })
  }
  return nodes.length === 0 ? undefined : nodes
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
function treeFromObject(record: Record<string, unknown>): readonly CacheDropNode[] {
  return childNodes(record, 0, { left: TREE_MAX_NODES }, { left: TREE_TEXT_BUDGET }) ?? []
}

/** 输入：原始请求体；输出：按 JSON 层级展开的结构树；解析失败时为空数组。 */
export function treeFromBody(body: string): readonly CacheDropNode[] {
  const record = parseJsonObject(body)
  return record === undefined ? [] : treeFromObject(record)
}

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

/**
 * 输入：任意 JSON 值。
 * 输出：键按字典序排列的规范字符串。
 * 预期：同一对象不同键顺序得到同一字符串，避免把序列化差异误判成前缀断点。
 */
function canonicalJson(value: unknown): string {
  if (value === undefined) return "null"
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`
}

/**
 * 输入：已解析的顶层 JSON 对象。
 * 输出：按顶层字段出现顺序拆开的段。
 * 预期：数组逐元素、其余字段整体一段，任意厂商请求形状都能拆。
 */
function fieldsFromObject(record: Record<string, unknown>): readonly Field[] {
  return Object.entries(record).map(([key, item]) =>
    Array.isArray(item)
      ? { key, array: true, items: item.map(canonicalJson) }
      : { key, array: false, items: [canonicalJson(item)] },
  )
}

/** 输入：顶层字段；输出：请求结构轮廓（段标识 + 字符数）。 */
function outlineOf(fields: readonly Field[]): readonly CacheDropSegment[] {
  const segments: CacheDropSegment[] = []
  for (const field of fields) {
    if (!field.array) {
      segments.push({ key: field.key, chars: codePointLength(field.items[0] ?? "") })
      continue
    }
    field.items.forEach((text, index) => {
      segments.push({ key: `${field.key}[${index.toString()}]`, chars: codePointLength(text) })
    })
  }
  return segments
}

/** 输入：段标识 + 原文；输出：截断后的原始请求片段。 */
function requestOf(segment: string, text: string): CacheDropRequest {
  const sliced = sliceCodePoints(text, 0, REQUEST_TEXT_MAX_CHARS)
  return {
    segment,
    text: sliced.text,
    truncated: sliced.truncated,
  }
}

/** 输入：原始请求体；输出：请求结构轮廓；解析失败时为空数组。 */
export function outlineFromBody(body: string): readonly CacheDropSegment[] {
  const record = parseJsonObject(body)
  return record === undefined ? [] : outlineOf(fieldsFromObject(record))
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
    outline: outlineOf(fieldsFromObject(record)),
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
