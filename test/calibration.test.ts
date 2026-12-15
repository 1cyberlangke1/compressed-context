import { describe, expect, it } from "vitest"

import {
  applyObservation,
  arrayToCoefs,
  calibrationCoefs,
  calibrationKey,
  clearPrefixAnchor,
  coefsToArray,
  createPrefixAnchor,
  DEFAULT_CALIBRATION,
  deltaFromAnchor,
  effectiveCoefsOf,
  estimateAnchoredUpperBound,
  estimateTokenUpperBound,
  fingerprintOfBuckets,
  flushCalibration,
  isCoefArrayInRange,
  loadCalibration,
  loadEffectiveCalibration,
  loadPrefixAnchor,
  modelCalibrationKey,
  normalizeModelName,
  parseCalibration,
  predictUcb,
  prefixFingerprint,
  recordCalibration,
  rememberPrefixAnchor,
  resetCalibration,
  safetyFactorOf,
  setManualCalibration,
  type CalibrationState,
} from "../src/compression/calibration.ts"
import {
  BUCKET_NAMES,
  DEFAULT_BUCKET_COEFS,
  emptyBuckets,
  hardCeilingFromBytes,
  priceBuckets,
} from "../src/shared/tokens.ts"
import type { StorageLike } from "../src/compression/state.ts"

/** 内存 storage：键值对，行为与插件 ctx.storage 一致。 */
function memoryStorage(): StorageLike {
  const values = new Map<string, unknown>()
  return {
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

/** 每个用例用独立模型 id：校准表有进程级缓存，共用 id 会串味。 */
let seq = 0
function freshModel(): { providerID: string; id: string } {
  seq += 1
  return { providerID: "prov", id: `model-${seq.toString()}` }
}

/** 同一个模型名、两个不同的提供商：用来验证共享层。 */
function providerPair(): readonly [
  { providerID: string; id: string },
  { providerID: string; id: string },
] {
  seq += 1
  const id = `shared-${seq.toString()}`
  return [
    { providerID: "prov-a", id },
    { providerID: "prov-b", id },
  ]
}

/** 构造纯 ASCII 的桶计数（只碰 latin/ws/punct 这些）。 */
function asciiBuckets(units: number) {
  const buckets = { ...emptyBuckets(), latin: units }
  return buckets
}

describe("calibration 默认值", () => {
  it("没有记录时等于离线先验", async () => {
    const effective = await loadEffectiveCalibration(memoryStorage(), freshModel())
    expect(effective.scope).toBe("default")
    expect(effective.source).toBe("prior")
    expect(effective.coefs).toEqual(DEFAULT_BUCKET_COEFS)
  })

  it("坏记录回落到先验状态", async () => {
    const storage = memoryStorage()
    const model = freshModel()
    await storage.set(modelCalibrationKey(model), { coefs: "x" })
    expect(await loadCalibration(storage, model)).toEqual(DEFAULT_CALIBRATION)
  })

  it("parseCalibration 接受合法状态、拒绝缺字段", () => {
    expect(parseCalibration({ ...DEFAULT_CALIBRATION })).toEqual(DEFAULT_CALIBRATION)
    expect(parseCalibration({ coefs: [1] })).toBeUndefined()
    expect(parseCalibration(null)).toBeUndefined()
  })

  it("键名归一化：共享层 trim + 小写，精确层保留原样", () => {
    expect(normalizeModelName("  DeepSeek-V4.1  ")).toBe("deepseek-v4.1")
    expect(modelCalibrationKey({ providerID: "p", id: " ABC " })).toBe("calibration:model:abc")
    expect(calibrationKey({ providerID: "p", id: "ABC" })).toBe("calibration:p/ABC")
  })

  it("系数数组与桶名对象可互转", () => {
    const arrays = coefsToArray(DEFAULT_BUCKET_COEFS)
    expect(arrays).toHaveLength(BUCKET_NAMES.length)
    expect(arrayToCoefs(arrays)).toEqual(DEFAULT_BUCKET_COEFS)
    // 长度不对时退回先验，避免把坏数据当系数用。
    expect(arrayToCoefs([1, 2, 3])).toEqual(DEFAULT_BUCKET_COEFS)
  })
})

describe("calibration 学习", () => {
  it("先验低估时学习值上升，并在足够样本后取代先验", () => {
    const buckets = asciiBuckets(80_000)
    const priorPred = priceBuckets(buckets, DEFAULT_BUCKET_COEFS)
    const target = Math.round(priorPred * 1.4)
    let state = DEFAULT_CALIBRATION
    for (let index = 0; index < 40; index += 1) {
      state = applyObservation(state, { buckets, realTokens: target, mediaTokens: 0 })
    }
    const learned = arrayToCoefs(state.coefs)
    expect(learned.latin).toBeGreaterThan(DEFAULT_BUCKET_COEFS.latin)
    const effective = effectiveCoefsOf(state)
    expect(effective.source).toBe("learned")
    expect(priceBuckets(buckets, effective.coefs)).toBeGreaterThan(priorPred)
  })

  it("观测到低估后，生效估算立即抬到不低于该真实样本；高估不会反向压低", () => {
    const buckets = asciiBuckets(80_000)
    const priorPred = priceBuckets(buckets, DEFAULT_BUCKET_COEFS)
    const underestimated = Math.ceil(priorPred * 1.4)
    const lifted = applyObservation(DEFAULT_CALIBRATION, {
      buckets,
      realTokens: underestimated,
      mediaTokens: 0,
    })
    expect(priceBuckets(buckets, effectiveCoefsOf(lifted).coefs)).toBeGreaterThanOrEqual(underestimated)

    const overestimated = applyObservation(DEFAULT_CALIBRATION, {
      buckets,
      realTokens: Math.floor(priorPred * 0.7),
      mediaTokens: 0,
    })
    expect(priceBuckets(buckets, effectiveCoefsOf(overestimated).coefs)).toBe(priorPred)
  })

  it("样本不足时仍然使用先验", () => {
    const buckets = asciiBuckets(80_000)
    const target = Math.round(priceBuckets(buckets, DEFAULT_BUCKET_COEFS) * 1.4)
    let state = DEFAULT_CALIBRATION
    for (let index = 0; index < 3; index += 1) {
      state = applyObservation(state, { buckets, realTokens: target, mediaTokens: 0 })
    }
    expect(effectiveCoefsOf(state).source).toBe("prior")
  })

  it("纯 ASCII 观测不会推动 CJK 系数", () => {
    const buckets = asciiBuckets(80_000)
    const target = Math.round(priceBuckets(buckets, DEFAULT_BUCKET_COEFS) * 1.3)
    let state = DEFAULT_CALIBRATION
    for (let index = 0; index < 50; index += 1) {
      state = applyObservation(state, { buckets, realTokens: target, mediaTokens: 0 })
    }
    const index = BUCKET_NAMES.indexOf("cjk")
    expect(state.coefs[index]).toBeCloseTo(DEFAULT_BUCKET_COEFS.cjk, 6)
  })

  it("没出现过的桶连收缩都不做", () => {
    const buckets = asciiBuckets(80_000)
    const target = Math.round(priceBuckets(buckets, DEFAULT_BUCKET_COEFS) * 1.3)
    let state = applyObservation(DEFAULT_CALIBRATION, { buckets, realTokens: target, mediaTokens: 0 })
    // 先手动把某个未出现的桶推离先验，再观测：它必须原地不动。
    const cjkIndex = BUCKET_NAMES.indexOf("cjk")
    state = { ...state, coefs: state.coefs.map((value, i) => (i === cjkIndex ? 1.5 : value)) }
    const next = applyObservation(state, { buckets, realTokens: target, mediaTokens: 0 })
    expect(next.coefs[cjkIndex]).toBe(1.5)
  })

  it("桶总数太少不采样", () => {
    const buckets = { ...emptyBuckets(), latin: 100 }
    expect(applyObservation(DEFAULT_CALIBRATION, { buckets, realTokens: 500, mediaTokens: 0 })).toBe(
      DEFAULT_CALIBRATION,
    )
  })

  it("真实 token 非正或缺失时跳过", () => {
    const buckets = asciiBuckets(80_000)
    expect(applyObservation(DEFAULT_CALIBRATION, { buckets, realTokens: 0, mediaTokens: 0 })).toBe(
      DEFAULT_CALIBRATION,
    )
    expect(applyObservation(DEFAULT_CALIBRATION, { buckets, realTokens: Number.NaN, mediaTokens: 0 })).toBe(
      DEFAULT_CALIBRATION,
    )
  })

  it("偏差超过 50% 的观测整条忽略，不再抬高低估上限", () => {
    const buckets = asciiBuckets(80_000)
    const prior = priceBuckets(buckets, DEFAULT_BUCKET_COEFS)
    const target = Math.round(prior * 3)
    const next = applyObservation(DEFAULT_CALIBRATION, { buckets, realTokens: target, mediaTokens: 0 })
    // 3x 属于脏观测：连上界都不更新，避免一次异常采样永久放大后续估算。
    expect(next).toBe(DEFAULT_CALIBRATION)
    expect(next.samples).toBe(0)
    expect(next.coefs).toEqual(DEFAULT_CALIBRATION.coefs)
    expect(priceBuckets(buckets, effectiveCoefsOf(next).coefs)).toBe(prior)
  })

  it("低估一半的观测不再被丢弃（对称基准）", () => {
    // 真实值是先验估算的 2 倍：相对真实误差 50%，旧的相对预测判断是 100% 会被丢。
    const buckets = asciiBuckets(80_000)
    const pred = priceBuckets(buckets, DEFAULT_BUCKET_COEFS)
    const target = Math.round(pred * 2)
    const next = applyObservation(DEFAULT_CALIBRATION, { buckets, realTokens: target, mediaTokens: 0 })
    expect(next.samples).toBe(1)
  })

  it("低估与高估同样幅度时对称处理", () => {
    const buckets = asciiBuckets(80_000)
    const pred = priceBuckets(buckets, DEFAULT_BUCKET_COEFS)
    // 真实值 = 预测一半：相对预测误差 50%，旧判断正好卡在边界不丢；对称基准也应不丢。
    const target = Math.round(pred / 2)
    const next = applyObservation(DEFAULT_CALIBRATION, { buckets, realTokens: target, mediaTokens: 0 })
    expect(next.samples).toBe(1)
  })

  it("偏差带符号：低估为负、高估为正", () => {
    const buckets = asciiBuckets(80_000)
    const pred = priceBuckets(buckets, DEFAULT_BUCKET_COEFS)
    // 真实值高于预测 → 估算偏低 → bias 为负
    const low = applyObservation(DEFAULT_CALIBRATION, {
      buckets,
      realTokens: Math.round(pred * 1.3),
      mediaTokens: 0,
    })
    expect(low.biasPrior).toBeLessThan(0)
    // 真实值低于预测 → 估算偏高 → bias 为正
    const high = applyObservation(DEFAULT_CALIBRATION, {
      buckets,
      realTokens: Math.round(pred / 1.3),
      mediaTokens: 0,
    })
    expect(high.biasPrior).toBeGreaterThan(0)
  })

  it("旧状态缺少偏差字段时按 0 处理", () => {
    const legacy = { ...DEFAULT_CALIBRATION, samples: 5, emaPrior: 0.1, emaLearned: 0.05 } as Record<string, unknown>
    delete legacy["biasPrior"]
    delete legacy["biasLearned"]
    const parsed = parseCalibration(legacy)
    expect(parsed?.biasPrior).toBe(0)
    expect(parsed?.biasLearned).toBe(0)
  })

  it("媒体 token 从目标值里扣掉", () => {
    const buckets = asciiBuckets(80_000)
    const target = Math.round(priceBuckets(buckets, DEFAULT_BUCKET_COEFS) * 1.3)
    const plain = applyObservation(DEFAULT_CALIBRATION, { buckets, realTokens: target, mediaTokens: 0 })
    const withMedia = applyObservation(DEFAULT_CALIBRATION, {
      buckets,
      realTokens: target + 5_000,
      mediaTokens: 5_000,
    })
    expect(withMedia.coefs).toEqual(plain.coefs)
  })
})

describe("calibration 两层键", () => {
  it("没设精确层时写共享层，其他提供商同样受益", async () => {
    const storage = memoryStorage()
    const [a, b] = providerPair()
    const buckets = asciiBuckets(80_000)
    const target = Math.round(priceBuckets(buckets, DEFAULT_BUCKET_COEFS) * 1.4)
    await recordCalibration(storage, a, { buckets, realTokens: target, mediaTokens: 0 })
    expect((await loadEffectiveCalibration(storage, a)).scope).toBe("model")
    expect(await calibrationCoefs(storage, a)).toEqual(await calibrationCoefs(storage, b))
  })

  it("精确层覆盖共享层，且只影响那一家", async () => {
    const storage = memoryStorage()
    const [a, b] = providerPair()
    const shared = coefsToArray(DEFAULT_BUCKET_COEFS)
    const manual = shared.map((value) => value * 1.2)
    expect(await setManualCalibration(storage, a, manual, "exact")).toBe(true)

    const effectiveA = await loadEffectiveCalibration(storage, a)
    expect(effectiveA.scope).toBe("exact")
    expect(coefsToArray(effectiveA.coefs)).toEqual(manual)

    const effectiveB = await loadEffectiveCalibration(storage, b)
    expect(effectiveB.scope).toBe("default")
  })

  it("删掉精确层后回落到共享层", async () => {
    const storage = memoryStorage()
    const [a] = providerPair()
    const buckets = asciiBuckets(80_000)
    const target = Math.round(priceBuckets(buckets, DEFAULT_BUCKET_COEFS) * 1.3)
    await recordCalibration(storage, a, { buckets, realTokens: target, mediaTokens: 0 })
    const shared = await calibrationCoefs(storage, a)
    await setManualCalibration(storage, a, coefsToArray(DEFAULT_BUCKET_COEFS).map((v) => v * 1.5), "exact")
    await resetCalibration(storage, a, "exact")
    expect((await loadEffectiveCalibration(storage, a)).scope).toBe("model")
    expect(await calibrationCoefs(storage, a)).toEqual(shared)
  })

  it("清共享层后回到先验", async () => {
    const storage = memoryStorage()
    const [a, b] = providerPair()
    const buckets = asciiBuckets(80_000)
    const target = Math.round(priceBuckets(buckets, DEFAULT_BUCKET_COEFS) * 1.3)
    await recordCalibration(storage, a, { buckets, realTokens: target, mediaTokens: 0 })
    await resetCalibration(storage, a, "model")
    expect(await calibrationCoefs(storage, a)).toEqual(DEFAULT_BUCKET_COEFS)
    expect(await calibrationCoefs(storage, b)).toEqual(DEFAULT_BUCKET_COEFS)
  })

  it("越界的手动系数被拒绝、不写入", async () => {
    const storage = memoryStorage()
    const model = freshModel()
    const tooBig = coefsToArray(DEFAULT_BUCKET_COEFS).map((value) => value * 99)
    expect(await setManualCalibration(storage, model, tooBig, "model")).toBe(false)
    expect(await setManualCalibration(storage, model, [1, 2], "model")).toBe(false)
    expect(await calibrationCoefs(storage, model)).toEqual(DEFAULT_BUCKET_COEFS)
  })

  it("isCoefArrayInRange 只接受每个桶都在区间内的数组", () => {
    expect(isCoefArrayInRange(coefsToArray(DEFAULT_BUCKET_COEFS))).toBe(true)
    expect(isCoefArrayInRange([Number.NaN])).toBe(false)
    expect(isCoefArrayInRange(coefsToArray(DEFAULT_BUCKET_COEFS).map(() => -1))).toBe(false)
  })
})


describe("校准写合并", () => {
  /** 输入：底层 storage；输出：统计 set 次数的包装。 */
  function countingStorage(inner: StorageLike): { readonly storage: StorageLike; readonly sets: () => number } {
    let sets = 0
    return {
      storage: {
        get: (key) => inner.get(key),
        set: (key, value) => {
          sets += 1
          return inner.set(key, value)
        },
        remove: (key) => inner.remove(key),
      },
      sets: () => sets,
    }
  }

  it("多次观测只写一次盘，读路径在 flush 前就能看到最新状态", async () => {
    const inner = memoryStorage()
    const counting = countingStorage(inner)
    const model = freshModel()
    const buckets = asciiBuckets(60_000)
    const realTokens = Math.round(priceBuckets(buckets, DEFAULT_BUCKET_COEFS))

    for (let i = 0; i < 3; i += 1) {
      await recordCalibration(counting.storage, model, { buckets, realTokens, mediaTokens: 0 })
    }

    expect(counting.sets()).toBe(0)
    expect((await loadCalibration(counting.storage, model)).samples).toBeGreaterThanOrEqual(1)

    await flushCalibration(counting.storage)
    expect(counting.sets()).toBe(1)
    expect(parseCalibration(await inner.get(modelCalibrationKey(model)))?.samples).toBe(
      (await loadCalibration(inner, model)).samples,
    )

    // 已落盘且状态不再变化时，再 flush 不应产生额外写入。
    await flushCalibration(counting.storage)
    expect(counting.sets()).toBe(1)
  })

  it("手填系数前先落掉未写盘的学习值，最终以手填值为准", async () => {
    const inner = memoryStorage()
    const counting = countingStorage(inner)
    const model = freshModel()
    const buckets = asciiBuckets(60_000)
    const realTokens = Math.round(priceBuckets(buckets, DEFAULT_BUCKET_COEFS))
    await recordCalibration(counting.storage, model, { buckets, realTokens, mediaTokens: 0 })

    const manual = coefsToArray(DEFAULT_BUCKET_COEFS).map((value) => value * 1.1)
    expect(await setManualCalibration(counting.storage, model, manual, "model")).toBe(true)
    await flushCalibration(counting.storage)

    const stored = parseCalibration(await inner.get(modelCalibrationKey(model)))
    expect(stored?.manual).toBe(true)
    expect(stored?.coefs).toEqual(manual)
  })

  it("重置前先落盘再删除，之后的 flush 不会把旧值写回来", async () => {
    const inner = memoryStorage()
    const counting = countingStorage(inner)
    const model = freshModel()
    const buckets = asciiBuckets(60_000)
    const realTokens = Math.round(priceBuckets(buckets, DEFAULT_BUCKET_COEFS))
    await recordCalibration(counting.storage, model, { buckets, realTokens, mediaTokens: 0 })

    await resetCalibration(counting.storage, model, "all")
    await flushCalibration(counting.storage)

    expect(await inner.get(modelCalibrationKey(model))).toBeUndefined()
    expect(await inner.get(calibrationKey(model))).toBeUndefined()
    expect(await calibrationCoefs(inner, model)).toEqual(DEFAULT_BUCKET_COEFS)
  })
})

describe("Batch 2B 四层上界估算", () => {
  /** 输入：目标倍数；输出：连打该目标的观测后的状态（asciiBuckets 口径）。 */
  function trainedState(ratio: number, rounds: number) {
    const buckets = asciiBuckets(80_000)
    const target = Math.round(priceBuckets(buckets, DEFAULT_BUCKET_COEFS) * ratio)
    let state = DEFAULT_CALIBRATION
    for (let i = 0; i < rounds; i += 1) state = applyObservation(state, { buckets, realTokens: target, mediaTokens: 0 })
    return { state, buckets, target }
  }

  it("冷启动不低估且尊重硬顶；硬顶更小时钳位到硬顶", () => {
    const buckets = asciiBuckets(80_000)
    const prior = priceBuckets(buckets, DEFAULT_BUCKET_COEFS)
    const truth = Math.round(prior * 1.3)
    const hard = hardCeilingFromBytes(80_000, 1, 0, 0)
    const cold = estimateTokenUpperBound(DEFAULT_CALIBRATION, buckets, { hardCeiling: hard })
    expect(cold).toBeGreaterThanOrEqual(truth)
    expect(cold).toBeLessThanOrEqual(hard)
    expect(predictUcb(DEFAULT_CALIBRATION, buckets)).toBeGreaterThan(prior)
    expect(estimateTokenUpperBound(DEFAULT_CALIBRATION, buckets, { hardCeiling: 1_000 })).toBe(1_000)
    expect(estimateTokenUpperBound(DEFAULT_CALIBRATION, emptyBuckets())).toBe(0)
  })

  it("重复观测单调收紧：每步不低于真值，末值低于首值与冷启动", () => {
    const buckets = asciiBuckets(80_000)
    const target = Math.round(priceBuckets(buckets, DEFAULT_BUCKET_COEFS) * 1.3)
    const cold = estimateTokenUpperBound(DEFAULT_CALIBRATION, buckets)
    let state = DEFAULT_CALIBRATION
    const estimates: number[] = []
    for (let i = 0; i < 60; i += 1) {
      state = applyObservation(state, { buckets, realTokens: target, mediaTokens: 0 })
      const estimate = estimateTokenUpperBound(state, buckets)
      estimates.push(estimate)
      expect(estimate).toBeGreaterThanOrEqual(target)
    }
    const first = estimates[0] ?? 0
    const last = estimates[estimates.length - 1] ?? 0
    expect(last).toBeLessThan(first)
    expect(last).toBeLessThan(cold)
    expect(last).toBeLessThanOrEqual(Math.round(target * 1.06))
  })

  it("未见桶方向（CJK）UCB 余量随其他桶训练反而变宽", () => {
    const { state } = trainedState(1.3, 40)
    const cjk = { ...emptyBuckets(), cjk: 20_000 }
    const cjkPrior = priceBuckets(cjk, DEFAULT_BUCKET_COEFS)
    const coldRatio = predictUcb(DEFAULT_CALIBRATION, cjk) / cjkPrior
    const trainedRatio = predictUcb(state, cjk) / cjkPrior
    expect(trainedRatio).toBeGreaterThan(coldRatio)
    expect(trainedRatio).toBeGreaterThan(1.5)
  })

  it("惊吓尖峰立即上跳安全因子且修正估算不低估", () => {
    const { state, buckets } = trainedState(1.3, 30)
    const before = state.safetyFactor ?? 1
    const spikeTarget = Math.round(priceBuckets(buckets, DEFAULT_BUCKET_COEFS) * 2)
    const spiked = applyObservation(state, { buckets, realTokens: spikeTarget, mediaTokens: 0 })
    expect(spiked.safetyFactor ?? 1).toBeGreaterThan(before * 1.2)
    expect(estimateTokenUpperBound(spiked, buckets)).toBeGreaterThanOrEqual(spikeTarget)
  })

  it("安全观测让安全因子缓慢衰减且不低于 1", () => {
    const { target } = trainedState(1.3, 1)
    let state: CalibrationState = { ...trainedState(1.3, 30).state, safetyFactor: 2 }
    const seen: number[] = []
    const buckets = asciiBuckets(80_000)
    for (let i = 0; i < 20; i += 1) {
      state = applyObservation(state, { buckets, realTokens: target, mediaTokens: 0 })
      seen.push(state.safetyFactor ?? 1)
    }
    expect(seen[0]).toBeCloseTo(1.95, 6)
    expect(seen[seen.length - 1] ?? 1).toBeLessThan(seen[0] ?? 1)
    for (const value of seen) expect(value).toBeGreaterThanOrEqual(1)
  })

  it("Pinball 非对称：同幅度低估的系数步长远大于高估", () => {
    const { state, buckets, target } = trainedState(1.3, 60)
    const reset = { ...state, coefs: [...DEFAULT_CALIBRATION.coefs] }
    const latin = BUCKET_NAMES.indexOf("latin")
    const priorCoef = DEFAULT_CALIBRATION.coefs[latin] ?? 0
    const prior = priceBuckets(buckets, DEFAULT_BUCKET_COEFS)
    const under = applyObservation(reset, { buckets, realTokens: target, mediaTokens: 0 })
    const over = applyObservation(reset, {
      buckets,
      realTokens: Math.round(prior / 1.3),
      mediaTokens: 0,
    })
    const underDelta = (under.coefs[latin] ?? 0) - priorCoef
    const overDelta = priorCoef - (over.coefs[latin] ?? 0)
    expect(underDelta).toBeGreaterThan(overDelta * 5)
  })

  it("前缀锚锁定已发送前缀，只对增量估算；变异/收缩时失效并回落全量", () => {
    const { state, buckets, target } = trainedState(1.3, 40)
    const anchor = createPrefixAnchor({
      sessionID: "sess-anchor",
      modelKey: "prov/model-x",
      fingerprint: fingerprintOfBuckets(buckets, 2),
      messageCount: 2,
      buckets,
      mediaTokens: 0,
      anchorTokens: target,
    })
    const current = { ...emptyBuckets(), latin: 100_000 }
    const deltaTrue = priceBuckets({ ...emptyBuckets(), latin: 20_000 }, {
      ...DEFAULT_BUCKET_COEFS,
      latin: DEFAULT_BUCKET_COEFS.latin * 1.3,
    })
    const anchored = estimateAnchoredUpperBound(state, anchor, {
      buckets: current,
      messageCount: 3,
      mediaTokens: 0,
    })
    expect(anchored).toBeGreaterThanOrEqual(target + deltaTrue)
    expect(anchored).toBeLessThan(estimateTokenUpperBound(state, current))
    // 指纹不符、桶减少、消息数减少都判失效。
    expect(
      deltaFromAnchor(anchor, { buckets: current, messageCount: 3, mediaTokens: 0, fingerprint: "deadbeef" }),
    ).toBeUndefined()
    const shrunk = { ...emptyBuckets(), latin: 70_000 }
    expect(deltaFromAnchor(anchor, { buckets: shrunk, messageCount: 3, mediaTokens: 0 })).toBeUndefined()
    expect(deltaFromAnchor(anchor, { buckets: current, messageCount: 1, mediaTokens: 0 })).toBeUndefined()
    expect(
      estimateAnchoredUpperBound(state, anchor, { buckets: shrunk, messageCount: 3, mediaTokens: 0 }),
    ).toBe(estimateTokenUpperBound(state, shrunk))
    // 指纹分段长度前缀：边界不同不碰撞，同输入恒同。
    expect(prefixFingerprint(["ab", "cd"])).toBe(prefixFingerprint(["ab", "cd"]))
    expect(prefixFingerprint(["ab", "cd"])).not.toBe(prefixFingerprint(["abc", "d"]))
  })

  it("锚存储按会话+模型隔离", () => {
    const anchor = createPrefixAnchor({
      sessionID: "sess-iso",
      modelKey: "prov/a",
      fingerprint: "x",
      messageCount: 1,
      buckets: asciiBuckets(80_000),
      mediaTokens: 0,
      anchorTokens: 12_000,
    })
    rememberPrefixAnchor(anchor)
    expect(loadPrefixAnchor("sess-iso", "prov/a")).toEqual(anchor)
    expect(loadPrefixAnchor("sess-iso", "prov/b")).toBeUndefined()
    expect(clearPrefixAnchor("sess-iso", "prov/a")).toBe(1)
    expect(loadPrefixAnchor("sess-iso", "prov/a")).toBeUndefined()
  })

  it("脏观测整条忽略，不抬高任何上界、不学系数也不写脏 EMA", () => {
    const { state, buckets } = trainedState(1.3, 30)
    const spikeTarget = Math.round(priceBuckets(buckets, DEFAULT_BUCKET_COEFS) * 10)
    const dirty = applyObservation(state, { buckets, realTokens: spikeTarget, mediaTokens: 0 })
    // 偏差 >50% 的观测不可信：必须原样返回，不能像旧逻辑那样在过滤前把上界永久钉高。
    expect(dirty).toBe(state)
  })

  it("单次低估抬高的上界会随安全观测逐步衰减回稳", () => {
    const { buckets, target } = trainedState(1.3, 30)
    let state = applyObservation(DEFAULT_CALIBRATION, {
      buckets,
      realTokens: Math.round(target * 1.3),
      mediaTokens: 0,
    })
    const raised = state.maxRatioPrior ?? 1
    expect(raised).toBeGreaterThan(1.5)
    const seen: number[] = []
    for (let i = 0; i < 30; i += 1) {
      state = applyObservation(state, { buckets, realTokens: target, mediaTokens: 0 })
      seen.push(state.maxRatioPrior ?? 1)
    }
    // 训练目标本身是先验的 1.3x：上界衰减到 1.3 附近并停住，不会永久停在最初尖峰 1.69。
    expect(seen[0] ?? 1).toBeLessThan(raised)
    expect(seen[seen.length - 1] ?? 1).toBeCloseTo(1.3, 3)
    expect(state.maxRatioLearned ?? 1).toBeLessThan(1.2)
  })

  it("旧版被污染的上界状态解析时重置，保留学习系数与样本", () => {
    const buckets = asciiBuckets(80_000)
    const priorPred = priceBuckets(buckets, DEFAULT_BUCKET_COEFS)
    const legacyRecord: Record<string, unknown> = {
      ...DEFAULT_CALIBRATION,
      samples: 67,
      emaPrior: 0.16,
      emaLearned: 0.48,
      maxRatioPrior: 4.55,
      maxRatioLearned: 3.21,
      safetyFactor: 2.09,
    }
    delete legacyRecord["boundVersion"]
    const parsed = parseCalibration(legacyRecord)
    expect(parsed).toBeDefined()
    if (parsed === undefined) return
    expect(parsed.samples).toBe(67)
    expect(parsed.maxRatioPrior).toBe(1)
    expect(parsed.maxRatioLearned).toBe(1)
    expect(parsed.safetyFactor).toBe(1)
    // 旧版固定放大约 4.55x；迁移后应回到先验估算量级。
    expect(priceBuckets(buckets, effectiveCoefsOf(parsed).coefs)).toBeCloseTo(priorPred, 6)
  })

  it("安全因子按模型隔离且旧 JSON 缺字段向后兼容", async () => {
    const storage = memoryStorage()
    const modelA = freshModel()
    const modelB = freshModel()
    const buckets = asciiBuckets(80_000)
    const spike = Math.round(priceBuckets(buckets, DEFAULT_BUCKET_COEFS) * 2)
    await recordCalibration(storage, modelA, { buckets, realTokens: spike, mediaTokens: 0 })
    expect((await loadCalibration(storage, modelA)).safetyFactor ?? 1).toBeGreaterThan(1)
    const stateB = await loadCalibration(storage, modelB)
    expect(stateB.safetyFactor).toBe(1)
    expect(stateB.coefs).toEqual(DEFAULT_CALIBRATION.coefs)
    // 旧状态无 safetyFactor：解析补 1；越界值钳回 1。
    const legacy = { ...(await loadCalibration(storage, modelA)) } as Record<string, unknown>
    delete legacy["safetyFactor"]
    const parsed = parseCalibration(legacy)
    expect(parsed?.safetyFactor).toBe(1)
    expect(parsed?.samples).toBe((await loadCalibration(storage, modelA)).samples)
    expect(safetyFactorOf(undefined)).toBe(1)
    expect(safetyFactorOf(0.5)).toBe(1)
    expect(safetyFactorOf(1.5)).toBe(1.5)
  })

  it("尖峰倍率不再永久钉死：脏观测不放大，安全观测衰减", () => {
    const buckets = asciiBuckets(80_000)
    const priorPred = priceBuckets(buckets, DEFAULT_BUCKET_COEFS)
    const spike = Math.round(priorPred * 10)
    const spiked = applyObservation(DEFAULT_CALIBRATION, {
      buckets,
      realTokens: spike,
      mediaTokens: 0,
    })
    // 10x 属于脏观测，整条忽略：生效估算保持先验量级，不会永久钉在尖峰倍率。
    const effective = effectiveCoefsOf(spiked).coefs
    expect(priceBuckets(buckets, effective)).toBe(priorPred)
    // 过滤后的温和低估仍会抬上界，但倍率有界且可随安全观测衰减。
    const lifted = applyObservation(DEFAULT_CALIBRATION, {
      buckets,
      realTokens: Math.round(priorPred * 1.4),
      mediaTokens: 0,
    })
    const liftedPred = priceBuckets(buckets, effectiveCoefsOf(lifted).coefs)
    expect(liftedPred).toBeGreaterThanOrEqual(Math.round(priorPred * 1.4))
    expect(liftedPred).toBeLessThan(priorPred * 2)
  })
})
