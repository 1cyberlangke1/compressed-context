import { describe, expect, it } from "vitest"

import {
  SCALE_DECAY,
  SCALE_FACTOR_MAX,
  SCALE_FACTOR_MIN,
  applyScaleTokens,
  computeScaleUpdate,
  exactScaleKey,
  flushAllScaleFeedback,
  loadEffectiveScale,
  modelScaleKey,
  recordScaleFeedback,
  type ScaleState,
} from "../src/compression/estimate-scale.ts"
import { createMemoryStorage as memoryStorage } from "./helpers.ts"

let seq = 0
/** 每个用例用独立模型 id：避免 storage key 撞车。 */
function freshModel(): { providerID: string; id: string } {
  seq += 1
  return { providerID: "prov", id: `model-${seq.toString()}` }
}

describe("estimate-scale 反馈规则", () => {
  it("正常低估立即抬到覆盖真实值", () => {
    const next = computeScaleUpdate(SCALE_FACTOR_MIN, 10_000, 11_500)
    expect(next).toBeCloseTo(11_500 / 10_000, 8)
    expect(applyScaleTokens(10_000, next ?? SCALE_FACTOR_MIN)).toBeGreaterThanOrEqual(11_500)
  })

  it("默认倍率严格为 1，不带任何偏置 hack", async () => {
    const storage = memoryStorage()
    const model = freshModel()
    expect(await loadEffectiveScale(storage, model)).toMatchObject({ factor: 1, scope: "default" })
    expect(applyScaleTokens(10_000, SCALE_FACTOR_MIN)).toBe(10_000)
  })

  it("旧 bug 回归：4.55 倍脏观测整条忽略，不永久抬高倍率", async () => {
    // 复现旧校准事故：真实 usage 异常为本地估算的 4.55 倍，旧逻辑会永久钉死 4.55x。
    expect(computeScaleUpdate(SCALE_FACTOR_MIN, 88_000, 400_000)).toBeUndefined()
    const storage = memoryStorage()
    const model = freshModel()
    await recordScaleFeedback(storage, model, {
      baseTokens: 88_000,
      realTokens: 400_000,
    })
    expect(storage.values.size).toBe(0)
    expect(await loadEffectiveScale(storage, model)).toMatchObject({
      factor: SCALE_FACTOR_MIN,
      scope: "default",
    })
  })

  it("所有被接受的观测都落在倍率上限内，封顶不会导致低估", () => {
    const atLimit = computeScaleUpdate(SCALE_FACTOR_MIN, 10_000, 30_000)
    expect(atLimit).toBe(3)
    expect(atLimit ?? 0).toBeLessThanOrEqual(SCALE_FACTOR_MAX)
    expect(applyScaleTokens(10_000, atLimit ?? 1)).toBeGreaterThanOrEqual(30_000)
    expect(computeScaleUpdate(SCALE_FACTOR_MIN, 10_000, 30_001)).toBeUndefined()
  })

  it("安全观测让倍率缓慢回落，但不低于 1 和本次观测所需倍率", () => {
    const first = computeScaleUpdate(1.5, 10_000, 10_000)
    expect(first).toBeCloseTo(1 + (1.5 - 1) * SCALE_DECAY, 8)
    let factor: number | undefined = 1.5
    for (let index = 0; index < 200; index += 1) {
      factor = computeScaleUpdate(factor ?? SCALE_FACTOR_MIN, 10_000, 10_000)
      expect(factor).toBeGreaterThanOrEqual(1)
    }
    expect(factor).toBeLessThan(1.1)
  })

  it("真实值小于估算时倍率保持保守下限，不会把估算压到原始 13 桶以下", () => {
    expect(computeScaleUpdate(SCALE_FACTOR_MIN, 10_000, 8_000)).toBe(SCALE_FACTOR_MIN)
    expect(computeScaleUpdate(1.3, 10_000, 8_000)).toBeLessThanOrEqual(1.3)
    expect(computeScaleUpdate(1.3, 10_000, 8_000)).toBeGreaterThanOrEqual(SCALE_FACTOR_MIN)
  })

  it("小样本也学习；非正真实值不更新倍率", () => {
    const small = computeScaleUpdate(SCALE_FACTOR_MIN, 100, 200)
    expect(small).toBeCloseTo(2, 8)
    expect(computeScaleUpdate(SCALE_FACTOR_MIN, 10_000, 0)).toBeUndefined()
    expect(computeScaleUpdate(SCALE_FACTOR_MIN, 10_000, Number.NaN)).toBeUndefined()
    expect(computeScaleUpdate(SCALE_FACTOR_MIN, 0, 100)).toBeUndefined()
  })

  it("旧版被污染的 4.55 倍状态解析回退到保守默认值", async () => {
    const storage = memoryStorage()
    const model = freshModel()
    await storage.set(modelScaleKey(model), { version: 1, factor: 4.55, samples: 10, updatedAt: 1 })
    expect(await loadEffectiveScale(storage, model)).toMatchObject({
      factor: SCALE_FACTOR_MIN,
      scope: "default",
    })
  })
})

describe("estimate-scale 全局与供应商层", () => {
  it("默认写全局模型层；同模型 id 的其他供应商共享它", async () => {
    const storage = memoryStorage()
    const model = { providerID: "prov-a", id: "DeepSeek-V4.1" }
    await recordScaleFeedback(storage, model, { baseTokens: 10_000, realTokens: 12_000 })
    const saved = storage.values.get(modelScaleKey(model)) as ScaleState | undefined
    expect(saved?.factor).toBeCloseTo(1.2, 8)
    expect(saved?.samples).toBe(1)
    const other = { providerID: "prov-b", id: "deepseek-v4.1" }
    expect(await loadEffectiveScale(storage, other)).toMatchObject({ factor: 1.2, scope: "model" })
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
    })
    expect(next).toBeCloseTo(1.25, 8)
    const exact = storage.values.get(exactScaleKey(model)) as ScaleState
    const shared = storage.values.get(modelScaleKey(model)) as ScaleState
    expect(exact.factor).toBeCloseTo(1.25, 8)
    expect(exact.samples).toBe(3)
    expect(shared.factor).toBe(1.2)
  })
})

describe("estimate-scale 写盘合并与稳态跳过", () => {
  it("稳态抖动 (< 0.005) 跳过写盘，默认 1x 无变化不落盘", async () => {
    const storage = memoryStorage()
    const model = freshModel()
    let sets = 0
    const origSet = storage.set.bind(storage)
    storage.set = async (key, value) => {
      sets += 1
      await origSet(key, value)
    }

    // 真实值小于估算，倍率保持 1：无持久化记录时也不写盘。
    await recordScaleFeedback(storage, model, { baseTokens: 10_000, realTokens: 9_000 })
    expect(sets).toBe(0)

    // 先抬升到 1.5x（上升尖峰立即落盘）。
    await recordScaleFeedback(storage, model, { baseTokens: 10_000, realTokens: 15_000 })
    expect(sets).toBe(1)

    // 观察到 1.499x：decay 后 1.499 (|diff|=0.001 < 0.005)，跳过写盘。
    await recordScaleFeedback(storage, model, { baseTokens: 10_000, realTokens: 14_990 })
    await flushAllScaleFeedback(storage)
    expect(sets).toBe(1)
  })

  it("向下衰减先更新内存缓存，flushAllScaleFeedback 后才落盘", async () => {
    const storage = memoryStorage()
    const model = freshModel()
    await recordScaleFeedback(storage, model, { baseTokens: 10_000, realTokens: 15_000 })
    const key = modelScaleKey(model)
    expect((storage.values.get(key) as ScaleState).factor).toBeCloseTo(1.5, 8)

    // 向下衰减：内存立即生效，磁盘暂保持旧值。
    const decayed = await recordScaleFeedback(storage, model, { baseTokens: 10_000, realTokens: 10_000 })
    expect(decayed).toBeCloseTo(1 + 0.5 * SCALE_DECAY, 8)
    expect((await loadEffectiveScale(storage, model)).factor).toBeCloseTo(decayed ?? 0, 8)
    expect((storage.values.get(key) as ScaleState).factor).toBeCloseTo(1.5, 8)

    // 显式 flush 后落盘。
    await flushAllScaleFeedback(storage)
    expect((storage.values.get(key) as ScaleState).factor).toBeCloseTo(decayed ?? 0, 8)
  })

  it("多步微小衰减累积超过 0.005 后仍会在 flush 时落盘（不发生累积漂移漏写）", async () => {
    const storage = memoryStorage()
    const model = freshModel()
    await recordScaleFeedback(storage, model, { baseTokens: 10_000, realTokens: 15_000 })
    const key = modelScaleKey(model)

    // 连续多步每次变化 < 0.005，但相对已落盘值 1.500 累积超过 0.005。
    await recordScaleFeedback(storage, model, { baseTokens: 10_000, realTokens: 14_700 })
    await recordScaleFeedback(storage, model, { baseTokens: 10_000, realTokens: 14_700 })
    await recordScaleFeedback(storage, model, { baseTokens: 10_000, realTokens: 14_700 })
    const expected = (await loadEffectiveScale(storage, model)).factor
    expect(1.5 - expected).toBeGreaterThanOrEqual(0.005)
    expect((storage.values.get(key) as ScaleState).factor).toBeCloseTo(1.5, 8)

    await flushAllScaleFeedback(storage)
    expect((storage.values.get(key) as ScaleState).factor).toBeCloseTo(expected, 8)
  })
})
