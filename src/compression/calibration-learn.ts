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
  BOUND_VERSION,
  calibrationKey,
  DEFAULT_CALIBRATION,
  DIM,
  EMA_ALPHA,
  FORGETTING,
  MAX_OBSERVATION_SKEW,
  MIN_SAMPLE_UNITS,
  modelCalibrationKey,
  PRIOR_ARRAY,
  quadraticForm,
  RIDGE_RAMP_SAMPLES,
  RIDGE_STRONG,
  RIDGE_WEAK,
  SAFETY_DECAY,
  SAFETY_EPS,
  safetyFactorOf,
  SIGMA_FLOOR_TOKENS,
  SIGMA_REL,
  UCB_Z,
  UNDER_WEIGHT,
  upperRatio,
  type CalibrationSample,
  type CalibrationState,
  type ResetScope,
  type WritableScope,
} from "./calibration-types.ts"
import {
  clearPrefixAnchorsForModel,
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
  // 对称基准：相对 max(估算,真实)。旧写法相对估算，低估会被放大（真实=估算2倍时判成100%丢掉），
  // 高估被缩小，于是低估模型永远进不来学；对称后低估/高估同幅度一视同仁，真脏观测仍照样丢。
  const skew = Math.abs(predLearned - target) / Math.max(predLearned, target)
  // 脏观测整条忽略：不能在过滤前更新上界，否则一次异常采样就会把 maxRatio/安全因子永久钉高，
  // 让后续所有估算被整体放大数倍（用户实际遇到过 4.55x 固定放大）。
  if (skew > MAX_OBSERVATION_SKEW) return state

  // 上界比只吸收本次干净观测，并按 SAFETY_DECAY 向 1 衰减，预测追上后自动回稳。
  const decayedPrior = 1 + (upperRatio(state.maxRatioPrior) - 1) * SAFETY_DECAY
  const decayedLearned = 1 + (upperRatio(state.maxRatioLearned) - 1) * SAFETY_DECAY
  const maxRatioPrior = Math.max(decayedPrior, target / predPrior)
  const maxRatioLearned = Math.max(decayedLearned, target / predLearned)
  // Layer 1+2（更新前口径）：y_ucb = w^T x + z*sqrt(x^T P x + sigma^2)，w 为当前学习系数。
  // 低估（target > m*y_ucb）立即上跳 m；安全则缓慢衰减回 1。
  const meanLearned = predLearned
  const sigma = Math.max(SIGMA_FLOOR_TOKENS, SIGMA_REL * meanLearned)
  const phiPphi = quadraticForm(state.p, phi)
  const yUcb = meanLearned + UCB_Z * Math.sqrt(phiPphi + sigma * sigma)
  const safetyBefore = safetyFactorOf(state.safetyFactor)
  const safetyFactor =
    yUcb > 0 && target > safetyBefore * yUcb
      ? Math.max(safetyBefore, (target / yUcb) * (1 + SAFETY_EPS))
      : 1 + (safetyBefore - 1) * SAFETY_DECAY
  const ratioState: CalibrationState = {
    ...state,
    maxRatioPrior,
    maxRatioLearned,
    safetyFactor,
    boundVersion: BOUND_VERSION,
  }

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
  // 非对称加权（Pinball）：低估（residual>0）权重 15、高估权重 1，
  // 加权 RLS 增益 K = w*P*phi / (lambda + w*phi^T P phi)，让 w 贴住上包络。
  const residual = target - predLearned
  const weight = residual > 0 ? UNDER_WEIGHT : 1
  // 稀疏提升：只算本次出现桶（active）的子矩阵，P*phi 与增益的其余维恒为掩码零。
  const active: number[] = []
  for (let i = 0; i < DIM; i += 1) if ((phi[i] ?? 0) > 0) active.push(i)
  const p = state.p.slice()
  const pPhi = new Array<number>(DIM).fill(0)
  for (const row of active) {
    let sum = 0
    for (const col of active) sum += (p[row * DIM + col] ?? 0) * (phi[col] ?? 0)
    pPhi[row] = sum
  }
  // phi^T P phi 已在 yUcb 结算时算过，直接复用省一次子矩阵遍历。
  const denom = FORGETTING + weight * phiPphi
  if (denom <= 0) return ratioState

  const gain = new Array<number>(DIM).fill(0)
  for (const i of active) {
    // 掩码：本次没出现的桶不接收误差，避免被相关维度间接推动。
    gain[i] = (weight * (pPhi[i] ?? 0)) / denom
  }

  const coefs = state.coefs.slice()
  for (const i of active) coefs[i] = (coefs[i] ?? 0) + (gain[i] ?? 0) * residual

  // 协方差更新标准 RLS 公式：P_next = (P - K * (phi^T * P)) / lambda；
  // 先算 phiP = phi^T P（只遍历 active 行），再做 K * phiP 外积，保证对称半正定且复杂度 O(|active| * DIM)。
  const phiP = new Array<number>(DIM).fill(0)
  for (const k of active) {
    const pk = phi[k] ?? 0
    if (pk === 0) continue
    for (let col = 0; col < DIM; col += 1) phiP[col] = (phiP[col] ?? 0) + pk * (p[k * DIM + col] ?? 0)
  }
  const nextP = new Array<number>(DIM * DIM).fill(0)
  for (let row = 0; row < DIM; row += 1) {
    const gRow = gain[row] ?? 0
    for (let col = 0; col < DIM; col += 1) {
      nextP[row * DIM + col] = ((p[row * DIM + col] ?? 0) - gRow * (phiP[col] ?? 0)) / FORGETTING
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

  // 事后结算：更新后同一 x 的上界必须覆盖本次真值，否则补跳安全因子到覆盖为止。
  // （更新前结算保证惊吓不丢证据，事后结算保证学完这步立刻不低估。）
  let postMean = 0
  for (const i of active) postMean += (phi[i] ?? 0) * (coefs[i] ?? 0)
  const postSigma = Math.max(SIGMA_FLOOR_TOKENS, SIGMA_REL * postMean)
  const postUcb = postMean + UCB_Z * Math.sqrt(quadraticForm(nextP, phi) + postSigma * postSigma)
  const finalSafety =
    postUcb > 0 && target > safetyFactor * postUcb
      ? Math.max(safetyFactor, (target / postUcb) * (1 + SAFETY_EPS))
      : safetyFactor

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
    boundVersion: BOUND_VERSION,
    safetyFactor: finalSafety,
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
  clearPrefixAnchorsForModel(calibrationKey(model))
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
