/**
 * 上下文统计的跨进程载体。
 *
 * 服务端插件把估算写进 session metadata，TUI 插件读出来按真实 usage 缩放。
 * 本模块只放纯函数：构造、校验、节流判断、metadata 合并、缩放。
 */

import { totalCategories, type TokenCategories } from "./tokens.ts"

/** metadata 里存放统计的键名，避免和其他插件撞车。 */
export const STATS_KEY = "compressed-context"

export const CATEGORY_KEYS = ["system", "tools", "tool", "text", "recent", "summaries", "media"] as const

export type CategoryKey = (typeof CATEGORY_KEYS)[number]

export interface ContextStats extends TokenCategories {
  readonly estimatedTotal: number
  readonly at: number
  /** 最新一条已完成请求发出前的估算总量；无真实反馈时缺省。 */
  readonly lastEstimate?: number
  /** 同一请求 provider 返回的真实 prompt token（input + cache.read + cache.write）。 */
  readonly lastReal?: number
}

/** 两次写入之间至少要有这么多 token 的变化，避免 durable 事件被刷屏。 */
export const PUBLISH_MIN_DELTA = 2_000

/** 输入：分类估算 + 时间戳；输出：带合计的统计对象。 */
export function createStats(categories: TokenCategories, now: number): ContextStats {
  return { ...categories, estimatedTotal: totalCategories(categories), at: now }
}

/** 输入：现有统计（可能没有）+ 最近请求估算与真实值；输出：附加了最新请求对比字段的统计。 */
export function withLastRequest(
  stats: ContextStats | undefined,
  lastEstimate: number,
  lastReal: number,
  now: number,
): ContextStats {
  const base =
    stats ??
    createStats(
      { system: 0, tools: 0, tool: 0, text: 0, recent: 0, summaries: 0, media: 0 },
      now,
    )
  return { ...base, lastEstimate, lastReal }
}

/** 输入：任意 metadata 值；输出：合法数字或 undefined。 */
function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * 输入：metadata 里的原始 JSON。
 * 输出：校验通过的统计对象；缺字段、类型不对或负数返回 undefined。
 * 预期：metadata 可能被别的版本或别的插件改写，解析必须防御。
 */
export function parseStats(value: unknown): ContextStats | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const record = value as Record<string, unknown>
  const system = readNumber(record["system"])
  const tools = readNumber(record["tools"])
  const tool = readNumber(record["tool"])
  const text = readNumber(record["text"])
  // 旧版本没有 recent 字段；缺省按 0 处理，避免统计整块失效。
  const recent = record["recent"] === undefined ? 0 : readNumber(record["recent"])
  const summaries = readNumber(record["summaries"])
  const media = readNumber(record["media"])
  const estimatedTotal = readNumber(record["estimatedTotal"])
  const at = readNumber(record["at"])
  const lastEstimate = record["lastEstimate"] === undefined ? undefined : readNumber(record["lastEstimate"])
  const lastReal = record["lastReal"] === undefined ? undefined : readNumber(record["lastReal"])
  if (
    system === undefined ||
    tools === undefined ||
    tool === undefined ||
    text === undefined ||
    recent === undefined ||
    summaries === undefined ||
    media === undefined ||
    estimatedTotal === undefined ||
    at === undefined
  ) {
    return undefined
  }
  return {
    system,
    tools,
    tool,
    text,
    recent,
    summaries,
    media,
    estimatedTotal,
    at,
    ...(lastEstimate !== undefined && lastReal !== undefined && lastReal > 0
      ? { lastEstimate, lastReal }
      : {}),
  }
}

/**
 * 输入：上一次发布的统计（可能没有）+ 本次统计。
 * 输出：是否值得写一次 metadata。
 * 预期：合计或任一分类变化达到阈值才写，减少 durable 事件。
 */
export function shouldPublish(previous: ContextStats | undefined, next: ContextStats): boolean {
  if (previous === undefined) return true
  if (Math.abs(next.estimatedTotal - previous.estimatedTotal) >= PUBLISH_MIN_DELTA) return true
  return CATEGORY_KEYS.some((key) => Math.abs(next[key] - previous[key]) >= PUBLISH_MIN_DELTA)
}

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

/**
 * 输入：已有 metadata + 本次统计。
 * 输出：保留其他键、替换 STATS_KEY 的新对象。
 * 预期：metadata 是整体替换语义，必须先合并再写。
 */
export function mergeMetadata(
  metadata: Readonly<Record<string, JsonValue>> | undefined,
  stats: ContextStats,
): Record<string, JsonValue> {
  const previous = parseStats(metadata?.[STATS_KEY])
  // 发布新一轮上下文估算时保留上一条请求的真实对比，直到下一次 step.ended 覆盖。
  const lastEstimate = stats.lastEstimate ?? previous?.lastEstimate
  const lastReal = stats.lastReal ?? previous?.lastReal
  return {
    ...(metadata ?? {}),
    [STATS_KEY]: {
      system: stats.system,
      tools: stats.tools,
      tool: stats.tool,
      text: stats.text,
      recent: stats.recent,
      summaries: stats.summaries,
      media: stats.media,
      estimatedTotal: stats.estimatedTotal,
      at: stats.at,
      ...(lastEstimate !== undefined && lastReal !== undefined
        ? { lastEstimate, lastReal }
        : {}),
    },
  }
}

/** 缩放倍率允许范围：与社区 TokenScope 一致，超出后不采用该倍率。 */
export const SCALE_MIN = 0.5
export const SCALE_MAX = 2

/** 输入：真实总量 + 本地估算总量；输出：缩放倍率；不在 0.5x~2x 内时返回 undefined。 */
export function scaleFactorOf(realTotal: number, localTotal: number): number | undefined {
  if (!Number.isFinite(realTotal) || !Number.isFinite(localTotal) || realTotal <= 0 || localTotal <= 0) {
    return undefined
  }
  const ratio = realTotal / localTotal
  if (!Number.isFinite(ratio) || ratio < SCALE_MIN || ratio > SCALE_MAX) return undefined
  return ratio
}

/**
 * 输入：分类估算 + 目标总量 + 是否强制缩放。
 * 输出：各类别缩放后的整数估算，合计精确等于目标总量（仅在缩放时）。
 * 预期：默认倍率不在 0.5x~2x 时原样返回未缩放估算；强制模式用于服务商真实总量锚定后的占比分配，
 *       四舍五入差额补到最大类别，保证各行之和与总量一致。
 */
export function scaleTokenCategories(
  categories: TokenCategories,
  targetTotal: number,
  options?: { readonly force?: boolean },
): TokenCategories {
  const sanitized = {} as Record<CategoryKey, number>
  for (const key of CATEGORY_KEYS) {
    const raw = categories[key]
    sanitized[key] = Number.isFinite(raw) && raw > 0 ? raw : 0
  }
  const localTotal = totalCategories(sanitized)
  if (!Number.isFinite(targetTotal) || targetTotal <= 0 || localTotal <= 0) {
    return {
      system: sanitized.system,
      tools: sanitized.tools,
      tool: sanitized.tool,
      text: sanitized.text,
      recent: sanitized.recent,
      summaries: sanitized.summaries,
      media: sanitized.media,
    }
  }
  const ratio = targetTotal / localTotal
  if (!Number.isFinite(ratio) || ratio <= 0) return sanitized
  if (options?.force !== true && scaleFactorOf(targetTotal, localTotal) === undefined) return sanitized
  const goal = Math.round(targetTotal)
  if (!Number.isFinite(goal) || goal <= 0) {
    return { system: 0, tools: 0, tool: 0, text: 0, recent: 0, summaries: 0, media: 0 }
  }
  const rounded = {} as Record<CategoryKey, number>
  const remainders: { key: CategoryKey; rem: number; index: number }[] = []
  let sum = 0
  for (let index = 0; index < CATEGORY_KEYS.length; index += 1) {
    const key = CATEGORY_KEYS[index]
    if (key === undefined) continue
    const exact = sanitized[key] * ratio
    const value = Number.isFinite(exact) && exact > 0 ? Math.floor(exact) : 0
    rounded[key] = value
    sum += value
    remainders.push({ key, rem: Number.isFinite(exact) ? exact - value : 0, index })
  }
  let diff = goal - sum
  if (diff > 0) {
    remainders.sort((a, b) => b.rem - a.rem || a.index - b.index)
    for (let i = 0; i < diff; i += 1) {
      const target = remainders[i % remainders.length]
      if (target !== undefined) rounded[target.key] += 1
    }
  } else if (diff < 0) {
    remainders.sort((a, b) => a.rem - b.rem || a.index - b.index)
    while (diff < 0) {
      let reduced = false
      for (const entry of remainders) {
        if (rounded[entry.key] > 0) {
          rounded[entry.key] -= 1
          diff += 1
          reduced = true
          if (diff === 0) break
        }
      }
      if (!reduced) break
    }
  }
  return {
    system: rounded.system,
    tools: rounded.tools,
    tool: rounded.tool,
    text: rounded.text,
    recent: rounded.recent,
    summaries: rounded.summaries,
    media: rounded.media,
  }
}

export interface ScaledCategory {
  readonly key: CategoryKey
  readonly value: number
  readonly pct: number
}

/**
 * 输入：估算统计 + 真实总量（0 表示上游没给）。
 * 输出：按真实总量缩放后的各类数值与百分比。
 * 预期：真实总量为正时总是按它缩放（不受 0.5x~2x 护栏限制），保证各行合计与真实占用同口径；
 *       百分比分母是缩放后的合计。真实总量缺失时保持原值。
 */
export function scaleCategories(stats: ContextStats, realTotal: number): readonly ScaledCategory[] {
  const scaled = scaleTokenCategories(stats, realTotal, { force: true })
  const total = totalCategories(scaled)
  return CATEGORY_KEYS.map((key) => {
    const value = scaled[key]
    return {
      key,
      value,
      pct: total > 0 ? Math.round((value / total) * 100) : 0,
    }
  })
}
