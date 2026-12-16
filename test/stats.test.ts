import { describe, expect, it } from "vitest"

import { formatTokens } from "../src/shared/format.ts"
import {
  createStats,
  mergeMetadata,
  parseStats,
  PUBLISH_MIN_DELTA,
  scaleCategories,
  scaleTokenCategories,
  shouldPublish,
  STATS_KEY,
  withLastRequest,
} from "../src/shared/stats.ts"

const categories = {
  system: 1_000,
  tools: 500,
  tool: 2_000,
  text: 1_500,
  recent: 0,
  summaries: 0,
  media: 0,
}

describe("createStats / parseStats", () => {
  it("合计等于各分类之和，且能原样解析", () => {
    const stats = createStats(categories, 123)
    expect(stats.estimatedTotal).toBe(5_000)
    expect(parseStats(stats)).toEqual(stats)
  })

  it("最新请求估算与真实值分别按字段保存，发布新上下文统计时保留对比", () => {
    const stats = withLastRequest(createStats(categories, 1), 5_150, 5_000, 2)
    expect(stats.lastEstimate).toBe(5_150)
    expect(stats.lastReal).toBe(5_000)
    expect(parseStats(stats)).toEqual(stats)
    const merged = mergeMetadata({ other: "keep" }, stats)
    const republished = mergeMetadata(merged, createStats({ ...categories, text: 1_600 }, 3))
    const parsed = parseStats(republished[STATS_KEY])
    expect(parsed?.lastEstimate).toBe(5_150)
    expect(parsed?.lastReal).toBe(5_000)
    expect(parsed?.text).toBe(1_600)
  })

  it("拒绝非对象、缺字段与负数", () => {
    expect(parseStats(undefined)).toBeUndefined()
    expect(parseStats("nope")).toBeUndefined()
    expect(parseStats({})).toBeUndefined()
    expect(parseStats({ ...createStats(categories, 1), system: -1 })).toBeUndefined()
  })

  it("旧统计缺少 recent 时按 0 兼容", () => {
    const legacy: Record<string, unknown> = { ...createStats(categories, 1) }
    delete legacy["recent"]
    expect(parseStats(legacy)?.recent).toBe(0)
  })
})

describe("shouldPublish", () => {
  it("首次发布，小变化不发布", () => {
    expect(shouldPublish(undefined, createStats(categories, 1))).toBe(true)
    const previous = createStats(categories, 1)
    const next = createStats({ ...categories, text: categories.text + 10 }, 2)
    expect(shouldPublish(previous, next)).toBe(false)
  })

  it("合计或单类变化达到阈值时发布", () => {
    const previous = createStats(categories, 1)
    expect(shouldPublish(previous, createStats({ ...categories, text: categories.text + PUBLISH_MIN_DELTA }, 2))).toBe(
      true,
    )
    expect(
      shouldPublish(
        previous,
        createStats(
          { ...categories, text: categories.text - PUBLISH_MIN_DELTA, tool: categories.tool + PUBLISH_MIN_DELTA },
          2,
        ),
      ),
    ).toBe(true)
  })
})

describe("mergeMetadata", () => {
  it("保留其他键并替换统计键", () => {
    const merged = mergeMetadata({ other: "keep", [STATS_KEY]: { stale: true } }, createStats(categories, 1))
    expect(merged["other"]).toBe("keep")
    expect(merged[STATS_KEY]).toMatchObject({ system: 1_000, estimatedTotal: 5_000 })
  })
})

describe("scaleCategories", () => {
  it("按真实总量缩放，百分比加总接近 100", () => {
    const rows = scaleCategories(createStats(categories, 1), 9_000)
    expect(rows.reduce((sum, row) => sum + row.value, 0)).toBe(9_000)
    expect(rows.find((row) => row.key === "tool")?.value).toBe(3_600)
    expect(rows.reduce((sum, row) => sum + row.pct, 0)).toBeGreaterThanOrEqual(99)
  })

  it("真实总量超出旧 0.5x~2x 范围时仍按真实总量缩放，行合计与真实一致", () => {
    const high = scaleCategories(createStats(categories, 1), 12_000)
    expect(high.find((row) => row.key === "system")?.value).toBe(2_400)
    expect(high.reduce((sum, row) => sum + row.value, 0)).toBe(12_000)
    const low = scaleCategories(createStats(categories, 1), 2_000)
    expect(low.find((row) => row.key === "system")?.value).toBe(400)
    expect(low.reduce((sum, row) => sum + row.value, 0)).toBe(2_000)
  })

  it("估算为 0 时全部为 0", () => {
    const stats = createStats({ system: 0, tools: 0, tool: 0, text: 0, recent: 0, summaries: 0, media: 0 }, 1)
    expect(scaleCategories(stats, 10_000).every((row) => row.value === 0 && row.pct === 0)).toBe(true)
  })
})

describe("scaleTokenCategories", () => {
  it("强制缩放时合计精确等于目标总量，四舍五入差额补到最大类别", () => {
    const source = { system: 1, tools: 1, tool: 1, text: 1, recent: 0, summaries: 0, media: 0 }
    const scaled = scaleTokenCategories(source, 10, { force: true })
    expect(scaled.system + scaled.tools + scaled.tool + scaled.text).toBe(10)
  })

  it("非强制时倍率超出范围原样返回", () => {
    const source = { system: 1_000, tools: 500, tool: 2_000, text: 1_500, recent: 0, summaries: 0, media: 0 }
    expect(scaleTokenCategories(source, 30_000)).toEqual(source)
    expect(scaleTokenCategories(source, 9_000).tool).toBe(3_600)
  })
})

describe("formatTokens", () => {
  it("按阈值切换单位", () => {
    expect(formatTokens(999)).toBe("999")
    expect(formatTokens(1_500)).toBe("1.5k")
    expect(formatTokens(15_000)).toBe("15k")
    expect(formatTokens(1_500_000)).toBe("1.5M")
  })

  it("非法输入不会显示 NaNM", () => {
    expect(formatTokens(Number.NaN)).toBe("0")
    expect(formatTokens(-1)).toBe("0")
  })
})
