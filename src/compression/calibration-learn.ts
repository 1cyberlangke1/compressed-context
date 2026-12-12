import type { ModelIdentity } from "../shared/settings.ts"
import {
  BUCKET_NAMES,
  DEFAULT_BUCKET_COEFS,
  priceBuckets,
  type BucketCounts,
} from "../shared/tokens.ts"
import {
  arrayToCoefs,
  bandOf,
  calibrationKey,
  DEFAULT_CALIBRATION,
  DIM,
  EMA_ALPHA,
  FORGETTING,
  MAX_OBSERVATION_SKEW,
  MIN_SAMPLE_UNITS,
  modelCalibrationKey,
  PRIOR_ARRAY,
  RIDGE_RAMP_SAMPLES,
  RIDGE_STRONG,
  RIDGE_WEAK,
  upperRatio,
  type CalibrationSample,
  type CalibrationState,
  type ResetScope,
  type WritableScope,
} from "./calibration-types.ts"
import {
  flushStaged,
  invalidateCache,
  loadEffectiveCalibration,
  readLayer,
  stageLayer,
  writeLayer,
} from "./calibration-store.ts"
import { sessionChains, withSessionLock } from "./session-lock.ts"
import type { StorageLike } from "./state.ts"

/** 输入：状态；输出：13 维计数向量。 */
function vectorOf(buckets: BucketCounts): number[] {
  return BUCKET_NAMES.map((name) => buckets[name])
}

/**
 * 输入：状态 + 观测。
 * 输出：更新后的状态；观测不可信时原样返回。
 * 预期：只在「本次出现过的桶」上更新系数与收缩，纯 ASCII 请求不会推动 CJK 系数。
 */
export function applyObservation(state: CalibrationState, sample: CalibrationSample): CalibrationState {
  const phi = vectorOf(sample.buckets)
  const units = phi.reduce((sum, value) => sum + value, 0)
  if (units < MIN_SAMPLE_UNITS) return state
  if (!Number.isFinite(sample.realTokens) || sample.realTokens <= 0) return state

  const target = sample.realTokens - Math.max(0, sample.mediaTokens)
  if (target <= 0) return state

  const learned = arrayToCoefs(state.coefs)
  const predLearned = priceBuckets(sample.buckets, learned)
  const predPrior = priceBuckets(sample.buckets, DEFAULT_BUCKET_COEFS)
  if (predLearned <= 0 || predPrior <= 0) return state
  // 先记录「真实比预测大」的比例，再做脏观测过滤：
  // 即使这次偏差大到不能参与系数学习，它仍是低估证据，必须把后续估算抬上去。
  const maxRatioPrior = Math.max(upperRatio(state.maxRatioPrior), target / predPrior)
  const maxRatioLearned = Math.max(upperRatio(state.maxRatioLearned), target / predLearned)
  const ratioState =
    maxRatioPrior === upperRatio(state.maxRatioPrior) &&
    maxRatioLearned === upperRatio(state.maxRatioLearned)
      ? state
      : { ...state, maxRatioPrior, maxRatioLearned }
  // 对称基准：相对 max(估算,真实)。旧写法相对估算，低估会被放大（真实=估算2倍时判成100%丢掉），
  // 高估被缩小，于是低估模型永远进不来学；对称后低估/高估同幅度一视同仁，真脏观测仍照样丢。
  const skew = Math.abs(predLearned - target) / Math.max(predLearned, target)
  if (skew > MAX_OBSERVATION_SKEW) return ratioState

  // 误差取绝对值用于「谁更准」的切换判定；偏差保留符号供展示是估多了还是估少了。
  const errorLearned = Math.abs(predLearned - target) / target
  const errorPrior = Math.abs(predPrior - target) / target
  const emaLearned =
    state.emaLearned === 0 ? errorLearned : state.emaLearned * (1 - EMA_ALPHA) + errorLearned * EMA_ALPHA
  const emaPrior = state.emaPrior === 0 ? errorPrior : state.emaPrior * (1 - EMA_ALPHA) + errorPrior * EMA_ALPHA
  const biasLearnedRaw = (predLearned - target) / target
  const biasPriorRaw = (predPrior - target) / target
  const biasLearned =
    (state.biasLearned ?? 0) === 0 ? biasLearnedRaw : (state.biasLearned ?? 0) * (1 - EMA_ALPHA) + biasLearnedRaw * EMA_ALPHA
  const biasPrior =
    (state.biasPrior ?? 0) === 0 ? biasPriorRaw : (state.biasPrior ?? 0) * (1 - EMA_ALPHA) + biasPriorRaw * EMA_ALPHA
  // 只记录「真实比预测大」的比例；一旦见过低估就永久把该来源的系数往高抬。
  // RLS：P 是 13×13 协方差，φ 是本次的桶计数向量。
  const p = state.p.slice()
  const pPhi = new Array<number>(DIM).fill(0)
  for (let row = 0; row < DIM; row += 1) {
    let sum = 0
    for (let col = 0; col < DIM; col += 1) sum += (p[row * DIM + col] ?? 0) * (phi[col] ?? 0)
    pPhi[row] = sum
  }
  let denom = FORGETTING
  for (let i = 0; i < DIM; i += 1) denom += (phi[i] ?? 0) * (pPhi[i] ?? 0)
  if (denom <= 0) return state

  const gain = new Array<number>(DIM).fill(0)
  for (let i = 0; i < DIM; i += 1) {
    // 掩码：本次没出现的桶不接收误差，避免被相关维度间接推动。
    gain[i] = (phi[i] ?? 0) > 0 ? (pPhi[i] ?? 0) / denom : 0
  }

  const residual = target - predLearned
  const coefs = state.coefs.slice()
  for (let i = 0; i < DIM; i += 1) coefs[i] = (coefs[i] ?? 0) + (gain[i] ?? 0) * residual

  // 协方差更新后再除以遗忘因子，保持持续适应能力。
  const nextP = new Array<number>(DIM * DIM).fill(0)
  for (let row = 0; row < DIM; row += 1) {
    for (let col = 0; col < DIM; col += 1) {
      let sum = 0
      for (let k = 0; k < DIM; k += 1) sum += (gain[k] ?? 0) * (p[k * DIM + col] ?? 0)
      nextP[row * DIM + col] = ((p[row * DIM + col] ?? 0) - (phi[row] ?? 0) * sum) / FORGETTING
    }
  }

  // 收缩只作用在本次出现过的桶上；按样本数从强到弱。
  const ridge = Math.max(RIDGE_WEAK, RIDGE_STRONG * (1 - state.samples / RIDGE_RAMP_SAMPLES))
  for (let i = 0; i < DIM; i += 1) {
    if ((phi[i] ?? 0) <= 0) continue
    const value = coefs[i] ?? 0
    coefs[i] = value + ridge * ((PRIOR_ARRAY[i] ?? 0) - value)
  }

  // 每维夹在「先验的一半到两倍」区间内。
  for (let i = 0; i < DIM; i += 1) {
    const band = bandOf(PRIOR_ARRAY[i] ?? 0)
    coefs[i] = Math.min(band.hi, Math.max(band.lo, coefs[i] ?? 0))
  }

  return {
    coefs,
    p: nextP,
    samples: state.samples + 1,
    updatedAt: Date.now(),
    emaPrior,
    emaLearned,
    biasPrior,
    biasLearned,
    maxRatioPrior,
    maxRatioLearned,
    // 第一次观测起，手填值也要和先验比一比；影子判定接手。
    manual: false,
  }
}

const chains = sessionChains(Symbol.for("compressed-context.calibration-chains"))

/** 输入：模型；输出：串行锁键。 */
function lockKey(model: ModelIdentity): string {
  return `${model.providerID}/${model.id}`
}

/**
 * 输入：storage + 模型 + 观测。
 * 输出：无。
 * 预期：按模型串行读改写；写回「当前生效的那一层」。
 */
export async function recordCalibration(
  storage: StorageLike,
  model: ModelIdentity,
  sample: CalibrationSample,
): Promise<void> {
  await withSessionLock(chains, lockKey(model), async () => {
    const effective = await loadEffectiveCalibration(storage, model)
    const next = applyObservation(effective.state, sample)
    if (next === effective.state) return
    const key = effective.scope === "exact" ? calibrationKey(model) : modelCalibrationKey(model)
    // 观测先留在内存：同一轮里多次 step 只产生一次写盘，读路径由 readLayer 覆盖。
    stageLayer(storage, key, next)
    invalidateCache(model, effective.scope !== "exact")
  })
}

/** 输入：系数数组；输出：是否每一项都落在对应区间（含边界）。 */
export function isCoefArrayInRange(values: readonly number[]): boolean {
  if (values.length !== DIM) return false
  for (let i = 0; i < DIM; i += 1) {
    const value = values[i] ?? Number.NaN
    const band = bandOf(PRIOR_ARRAY[i] ?? 0)
    if (!Number.isFinite(value) || value < band.lo || value > band.hi) return false
  }
  return true
}

/**
 * 输入：storage + 模型 + 用户手填的系数 + 目标层。
 * 输出：写入是否成功。
 * 预期：越界值拒绝写入；手填后清空误差记录，让学习重新证明自己。
 */
export async function setManualCalibration(
  storage: StorageLike,
  model: ModelIdentity,
  values: readonly number[],
  scope: WritableScope,
): Promise<boolean> {
  if (!isCoefArrayInRange(values)) return false
  await withSessionLock(chains, lockKey(model), async () => {
    const key = scope === "exact" ? calibrationKey(model) : modelCalibrationKey(model)
    // 手填值必须成为最新状态：先落掉内存值，再覆盖写盘。
    await flushStaged(storage)
    const current = (await readLayer(storage, key)) ?? DEFAULT_CALIBRATION
    await writeLayer(storage, key, {
      ...current,
      coefs: [...values],
      updatedAt: Date.now(),
      emaPrior: 0,
      emaLearned: 0,
      // 手填后立刻生效；第一次观测起交给影子判定。
      manual: true,
    })
    invalidateCache(model, scope === "model")
  })
  return true
}

/** 输入：storage + 模型 + 重置范围；输出：无；预期：删掉的层回落到下一层或先验。 */
export async function resetCalibration(
  storage: StorageLike,
  model: ModelIdentity,
  scope: ResetScope,
): Promise<void> {
  const keys =
    scope === "all"
      ? [calibrationKey(model), modelCalibrationKey(model)]
      : [scope === "exact" ? calibrationKey(model) : modelCalibrationKey(model)]
  invalidateCache(model, scope !== "exact")
  await withSessionLock(chains, lockKey(model), async () => {
    // 先落掉待写状态，否则随后的 flush 会把刚删掉的层重新写回来。
    await flushStaged(storage)
    for (const key of keys) {
      try {
        await storage.remove(key)
      } catch {
        // best effort
      }
    }
  })
}
