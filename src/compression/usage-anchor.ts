import { emptyBuckets, type BucketCounts } from "../shared/tokens.ts"

/** 锚定倍率允许范围：与社区 TokenScope 一致，超出后不采用该倍率。 */
export const ANCHOR_SCALE_MIN = 0.5
export const ANCHOR_SCALE_MAX = 2

/** 内存最多保留多少个会话+模型锚；超出按插入顺序淘汰最旧条目。 */
const MAX_USAGE_ANCHORS = 128

/**
 * 真实 usage 锚：上一次请求的本地估算构成 + 服务商返回的真实 prompt token。
 *
 * 输入：会话/模型键、消息数、桶计数、媒体 token、本地总量与真实总量。
 * 输出：锚快照（桶计数深拷贝）。
 * 预期：后续请求只对「当前 − 锚」的本地增量按夹紧后的倍率缩放，再加到真实前缀总量上；
 *       前缀被压缩/回退导致桶或消息数减少时锚失效。
 */
export interface UsageAnchor {
  readonly sessionID: string
  readonly modelKey: string
  readonly messageCount: number
  readonly buckets: BucketCounts
  readonly mediaTokens: number
  /** 锚定请求的本地估算总量（含媒体）。 */
  readonly localTotal: number
  /** 锚定请求的服务商真实 prompt token（input + cache.read + cache.write）。 */
  readonly realTotal: number
  readonly at: number
}

/** 输入：模型；输出：锚键（provider/model）。 */
export function usageAnchorModelKey(model: { readonly providerID: string; readonly id: string }): string {
  return `${model.providerID}/${model.id}`
}

/**
 * 输入：真实总量 + 本地估算总量。
 * 输出：合理范围内的缩放倍率；任一非正、非有限或超出 0.5x~2x 时返回 undefined。
 * 预期：局部估算失真时宁可不缩放，也不把异常倍率乘到后续增量上。
 */
export function usageScaleFactor(realTotal: number, localTotal: number): number | undefined {
  if (!Number.isFinite(realTotal) || !Number.isFinite(localTotal) || realTotal <= 0 || localTotal <= 0) {
    return undefined
  }
  const ratio = realTotal / localTotal
  if (!Number.isFinite(ratio) || ratio < ANCHOR_SCALE_MIN || ratio > ANCHOR_SCALE_MAX) return undefined
  return ratio
}

/** 输入：锚字段；输出：规整后的锚快照。预期：桶计数深拷贝，负值归零，与调用方后续修改脱钩。 */
export function createUsageAnchor(input: {
  readonly sessionID: string
  readonly modelKey: string
  readonly messageCount: number
  readonly buckets: BucketCounts
  readonly mediaTokens: number
  readonly localTotal: number
  readonly realTotal: number
  readonly at: number
}): UsageAnchor {
  const clampNonNegative = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0)
  return {
    sessionID: input.sessionID,
    modelKey: input.modelKey,
    messageCount: clampNonNegative(Math.floor(input.messageCount)),
    buckets: { ...input.buckets },
    mediaTokens: clampNonNegative(Math.floor(input.mediaTokens)),
    localTotal: clampNonNegative(input.localTotal),
    realTotal: clampNonNegative(input.realTotal),
    at: input.at,
  }
}

export interface AnchorDelta {
  readonly buckets: BucketCounts
  readonly mediaTokens: number
  /** 当前本地总量 − 锚本地总量（含媒体增量）。 */
  readonly localDelta: number
}

/**
 * 输入：锚 + 当前请求的桶计数/消息数/媒体/本地总量。
 * 输出：纯增量；任一桶回退、消息数减少、媒体减少或本地总量回退时 undefined。
 * 预期：压缩、回退或前缀改写（尺寸变短）会直接判锚失效。
 */
export function deltaFromAnchor(
  anchor: UsageAnchor,
  current: {
    readonly buckets: BucketCounts
    readonly messageCount: number
    readonly mediaTokens: number
    readonly localTotal: number
  },
): AnchorDelta | undefined {
  if (current.messageCount < anchor.messageCount) return undefined
  if (current.mediaTokens < anchor.mediaTokens) return undefined
  const buckets: Record<keyof BucketCounts, number> = { ...emptyBuckets() }
  for (const name of Object.keys(anchor.buckets) as (keyof BucketCounts)[]) {
    const diff = current.buckets[name] - anchor.buckets[name]
    if (!Number.isFinite(diff) || diff < 0) return undefined
    buckets[name] = diff
  }
  const localDelta = current.localTotal - anchor.localTotal
  if (!Number.isFinite(localDelta) || localDelta < 0) return undefined
  return {
    buckets: { ...emptyBuckets(), ...buckets },
    mediaTokens: current.mediaTokens - anchor.mediaTokens,
    localDelta,
  }
}

/**
 * 输入：锚 + 当前请求的本地构成。
 * 输出：锚定后的估算总量与采用的缩放倍率；锚失效时 undefined。
 * 预期：真实前缀总量直接取服务商 usage，只对新增本地增量乘 0.5x~2x 内的倍率；
 *       倍率超出范围时按 1 处理，避免单次失真污染后续估算。
 */
export function anchoredEstimate(
  anchor: UsageAnchor,
  current: {
    readonly buckets: BucketCounts
    readonly messageCount: number
    readonly mediaTokens: number
    readonly localTotal: number
  },
): { readonly total: number; readonly scale: number } | undefined {
  const delta = deltaFromAnchor(anchor, current)
  if (delta === undefined) return undefined
  const scale = usageScaleFactor(anchor.realTotal, anchor.localTotal) ?? 1
  return {
    total: Math.round(anchor.realTotal + delta.localDelta * scale),
    scale,
  }
}

const anchors = new Map<string, UsageAnchor>()

/** 输入：会话 + 模型键；输出：内存表键。 */
function tableKey(sessionID: string, modelKey: string): string {
  return `${sessionID}\u0000${modelKey}`
}

/** 输入：锚；输出：无。预期：同会话同模型覆盖旧锚，超过容量淘汰最旧条目。 */
export function rememberUsageAnchor(anchor: UsageAnchor): void {
  const key = tableKey(anchor.sessionID, anchor.modelKey)
  anchors.delete(key)
  anchors.set(key, anchor)
  while (anchors.size > MAX_USAGE_ANCHORS) {
    const oldest = anchors.keys().next().value
    if (oldest === undefined) break
    anchors.delete(oldest)
  }
}

/** 输入：会话 + 模型键；输出：锚或 undefined。 */
export function loadUsageAnchor(sessionID: string, modelKey: string): UsageAnchor | undefined {
  return anchors.get(tableKey(sessionID, modelKey))
}

/** 输入：会话（模型键可选）；输出：删除条数。预期：不给模型键时清该会话全部锚。 */
export function clearUsageAnchor(sessionID: string, modelKey?: string): number {
  if (modelKey !== undefined) return anchors.delete(tableKey(sessionID, modelKey)) ? 1 : 0
  let removed = 0
  for (const [key, anchor] of anchors) {
    if (anchor.sessionID !== sessionID) continue
    anchors.delete(key)
    removed += 1
  }
  return removed
}
