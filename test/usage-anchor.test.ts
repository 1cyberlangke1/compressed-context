import { describe, expect, it } from "vitest"

import {
  ANCHOR_SCALE_MAX,
  ANCHOR_SCALE_MIN,
  anchoredEstimate,
  clearUsageAnchor,
  createUsageAnchor,
  deltaFromAnchor,
  loadUsageAnchor,
  rememberUsageAnchor,
  usageScaleFactor,
  type UsageAnchor,
} from "../src/compression/usage-anchor.ts"
import { emptyBuckets, type BucketCounts } from "../src/shared/tokens.ts"

/** 输入：latin 桶字符数；输出：桶计数。预期：只填 latin 桶，便于验算。 */
function buckets(latin: number): BucketCounts {
  return { ...emptyBuckets(), latin }
}

/** 输入：锚参数覆盖；输出：合法锚。预期：默认真实量=本地量=10 万。 */
function anchorOf(overrides: Partial<UsageAnchor> = {}): UsageAnchor {
  return {
    sessionID: "ses_anchor",
    modelKey: "prov/model",
    messageCount: 2,
    buckets: buckets(10_000),
    mediaTokens: 0,
    localTotal: 100_000,
    realTotal: 100_000,
    at: 1,
    ...overrides,
  }
}

describe("usage-anchor 倍率", () => {
  it("真实量在本地估算的 0.5x~2x 内返回缩放倍率", () => {
    expect(usageScaleFactor(88_000, 90_000)).toBeCloseTo(88_000 / 90_000, 8)
    expect(usageScaleFactor(50_000, 100_000)).toBe(0.5)
    expect(usageScaleFactor(200_000, 100_000)).toBe(2)
  })

  it("超出 0.5x~2x 或非法值返回 undefined，不采用失真倍率", () => {
    expect(usageScaleFactor(409_000, 88_000)).toBeUndefined()
    expect(usageScaleFactor(20_000, 100_000)).toBeUndefined()
    expect(usageScaleFactor(0, 100_000)).toBeUndefined()
    expect(usageScaleFactor(100_000, 0)).toBeUndefined()
    expect(ANCHOR_SCALE_MIN).toBe(0.5)
    expect(ANCHOR_SCALE_MAX).toBe(2)
  })
})

describe("usage-anchor 增量", () => {
  it("前缀只增不减时返回纯增量桶与本地增量", () => {
    const anchor = anchorOf()
    const delta = deltaFromAnchor(anchor, {
      buckets: buckets(12_000),
      messageCount: 3,
      mediaTokens: 0,
      localTotal: 120_000,
    })
    expect(delta?.buckets.latin).toBe(2_000)
    expect(delta?.localDelta).toBe(20_000)
  })

  it("任一桶回退、消息数变少、媒体变少或本地总量回退都判锚失效", () => {
    const anchor = anchorOf()
    expect(
      deltaFromAnchor(anchor, {
        buckets: buckets(9_999),
        messageCount: 2,
        mediaTokens: 0,
        localTotal: 100_000,
      }),
    ).toBeUndefined()
    expect(
      deltaFromAnchor(anchor, {
        buckets: buckets(10_000),
        messageCount: 1,
        mediaTokens: 0,
        localTotal: 100_000,
      }),
    ).toBeUndefined()
    const mediaAnchor = anchorOf({ mediaTokens: 10 })
    expect(
      deltaFromAnchor(mediaAnchor, {
        buckets: buckets(10_000),
        messageCount: 2,
        mediaTokens: 0,
        localTotal: 100_000,
      }),
    ).toBeUndefined()
    expect(
      deltaFromAnchor(anchor, {
        buckets: buckets(10_000),
        messageCount: 2,
        mediaTokens: 0,
        localTotal: 99_000,
      }),
    ).toBeUndefined()
  })

  it("正常锚定：真实前缀 + 按合理倍率缩放的增量", () => {
    const anchor = anchorOf({ realTotal: 88_000, localTotal: 90_000 })
    const result = anchoredEstimate(anchor, {
      buckets: buckets(11_000),
      messageCount: 3,
      mediaTokens: 0,
      localTotal: 100_000,
    })
    // 增量 10k 按 88/90 缩放 ≈9.78k，总估算约 97.78k，而不是 4.5 倍放大到 400k+。
    expect(result?.scale).toBeCloseTo(88_000 / 90_000, 8)
    expect(result?.total).toBe(Math.round(88_000 + 10_000 * (88_000 / 90_000)))
  })

  it("锚倍率失真时仍用真实前缀锚定，但不把失真倍率乘到增量上", () => {
    const anchor = anchorOf({ realTotal: 88_000, localTotal: 20_000 })
    const result = anchoredEstimate(anchor, {
      buckets: buckets(11_000),
      messageCount: 3,
      mediaTokens: 0,
      localTotal: 22_000,
    })
    expect(result?.scale).toBe(1)
    expect(result?.total).toBe(90_000)
  })
})

describe("usage-anchor 内存存储", () => {
  it("按会话+模型隔离，可清单个模型或整个会话", () => {
    const anchor = anchorOf({ sessionID: "ses_store_a", modelKey: "prov/a" })
    rememberUsageAnchor(anchor)
    expect(loadUsageAnchor("ses_store_a", "prov/a")).toEqual(anchor)
    expect(loadUsageAnchor("ses_store_a", "prov/b")).toBeUndefined()
    expect(clearUsageAnchor("ses_store_a", "prov/a")).toBe(1)
    expect(loadUsageAnchor("ses_store_a", "prov/a")).toBeUndefined()
    rememberUsageAnchor(anchor)
    expect(clearUsageAnchor("ses_store_a")).toBe(1)
  })

  it("createUsageAnchor 深拷贝桶计数并规整非法数值", () => {
    const source = { ...emptyBuckets(), latin: 50 }
    const created = createUsageAnchor({
      sessionID: "s",
      modelKey: "m",
      messageCount: -1,
      buckets: source,
      mediaTokens: -5,
      localTotal: -10,
      realTotal: -20,
      at: 5,
    })
    source.latin = 999
    expect(created.buckets.latin).toBe(50)
    expect(created.messageCount).toBe(0)
    expect(created.mediaTokens).toBe(0)
    expect(created.localTotal).toBe(0)
    expect(created.realTotal).toBe(0)
  })
})
