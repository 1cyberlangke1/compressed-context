import { describe, expect, it } from "vitest"

import {
  SCALE_DECAY,
  SCALE_FACTOR_MAX,
  SCALE_MARGIN,
  computeScaleUpdate,
  exactScaleKey,
  loadEffectiveScale,
  modelScaleKey,
  recordScaleFeedback,
  type ScaleState,
} from "../src/compression/estimate-scale.ts"
import type { StorageLike } from "../src/compression/state.ts"

/** 内存 storage：键值对，行为与插件 ctx.storage 一致。 */
function memoryStorage(): StorageLike & { readonly values: Map<string, unknown> } {
  const values = new Map<string, unknown>()
  return {
    values,
    get: (key) => Promise.resolve(values.get(key) as never),
    set: (key, value) => {
      values.set(key, value)
      return Promise.resolve()
    },
    remove: (key) => {
      values.delete(key)
      return Promise.resolve()
    },
  }
}

let seq = 0
/** 每个用例用独立模型 id：避免 storage key 撞车。 */
function freshModel(): { providerID: string; id: string } {
  seq += 1
  return { providerID: "prov", id: `model-${seq.toString()}` }
}

describe("estimate-scale 反馈规则", () => {
  it("正常低估立即抬到覆盖真实值并带 +1% 余量", () => {
    const next = computeScaleUpdate(1, 10_000, 11_500)
    expect(next).toBeCloseTo((11_500 / 10_000) * SCALE_MARGIN, 8)
    expect(10_000 * (next ?? 1)).toBeGreaterThanOrEqual(11_500 * SCALE_MARGIN)
  })

  it("旧 bug 回归：4.55 倍脏观测整条忽略，不永久抬高倍率", async () => {
    // 复现旧校准事故：真实 usage 异常为本地估算的 4.55 倍，旧逻辑会永久钉死 4.55x。
    expect(computeScaleUpdate(1, 88_000, 400_000)).toBeUndefined()
    const storage = memoryStorage()
    const model = freshModel()
    await recordScaleFeedback(storage, model, {
      baseTokens: 88_000,
      realTokens: 400_000,
      mediaTokens: 0,
    })
    expect(storage.values.size).toBe(0)
    expect(await loadEffectiveScale(storage, model)).toMatchObject({ factor: 1, scope: "default" })
  })

  it("倍率有硬上限，不会被单次较高观测带飞", () => {
    const next = computeScaleUpdate(1, 10_000, 25_000)
    expect(next).toBe(SCALE_FACTOR_MAX)
  })

  it("安全观测让倍率缓慢回落，但不低于 1 和本次观测所需倍率", () => {
    const first = computeScaleUpdate(1.5, 10_000, 10_000)
    expect(first).toBeCloseTo(1 + (1.5 - 1) * SCALE_DECAY, 8)
    let factor: number | undefined = 1.5
    for (let index = 0; index < 200; index += 1) {
      factor = computeScaleUpdate(factor ?? 1, 10_000, 10_000)
      expect(factor).toBeGreaterThanOrEqual(SCALE_MARGIN)
    }
    expect(factor).toBeLessThan(1.1)
  })

  it("真实值小于估算时倍率保持 1，不会把估算压到原始 13 桶以下", () => {
    expect(computeScaleUpdate(1, 10_000, 8_000)).toBe(1)
    expect(computeScaleUpdate(1.3, 10_000, 8_000)).toBeLessThanOrEqual(1.3)
  })

  it("小样本、带媒体、非正真实值都不更新倍率", () => {
    expect(computeScaleUpdate(1, 999, 2_000)).toBeUndefined()
    expect(computeScaleUpdate(1, 10_000, 12_000, 10)).toBeUndefined()
    expect(computeScaleUpdate(1, 10_000, 0)).toBeUndefined()
    expect(computeScaleUpdate(1, 10_000, Number.NaN)).toBeUndefined()
  })

  it("旧版被污染的 4.55 倍状态解析回退到 1", async () => {
    const storage = memoryStorage()
    const model = freshModel()
    await storage.set(modelScaleKey(model), { version: 1, factor: 4.55, samples: 10, updatedAt: 1 })
    expect(await loadEffectiveScale(storage, model)).toMatchObject({ factor: 1, scope: "default" })
  })
})

describe("estimate-scale 全局与供应商层", () => {
  it("默认写全局模型层；同模型 id 的其他供应商共享它", async () => {
    const storage = memoryStorage()
    const model = { providerID: "prov-a", id: "DeepSeek-V4.1" }
    await recordScaleFeedback(storage, model, { baseTokens: 10_000, realTokens: 12_000, mediaTokens: 0 })
    const saved = storage.values.get(modelScaleKey(model)) as ScaleState | undefined
    expect(saved?.factor).toBeCloseTo(1.212, 8)
    expect(saved?.samples).toBe(1)
    const other = { providerID: "prov-b", id: "deepseek-v4.1" }
    expect(await loadEffectiveScale(storage, other)).toMatchObject({ factor: 1.212, scope: "model" })
  })

  it("特定供应商层优先于全局层，存在时反馈只更新供应商层", async () => {
    const storage = memoryStorage()
    const model = freshModel()
    await storage.set(modelScaleKey(model), { version: 1, factor: 1.2, samples: 3, updatedAt: 1 })
    await storage.set(exactScaleKey(model), { version: 1, factor: 1.1, samples: 2, updatedAt: 1 })
    expect(await loadEffectiveScale(storage, model)).toMatchObject({ factor: 1.1, scope: "exact" })

    const next = await recordScaleFeedback(storage, model, {
      baseTokens: 10_000,
      realTokens: 12_500,
      mediaTokens: 0,
    })
    expect(next).toBeCloseTo(1.2625, 8)
    const exact = storage.values.get(exactScaleKey(model)) as ScaleState
    const shared = storage.values.get(modelScaleKey(model)) as ScaleState
    expect(exact.factor).toBeCloseTo(1.2625, 8)
    expect(exact.samples).toBe(3)
    expect(shared.factor).toBe(1.2)
  })
})
