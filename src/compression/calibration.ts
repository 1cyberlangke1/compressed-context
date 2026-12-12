import type { ModelIdentity } from "../shared/settings.ts"
import {
  BUCKET_NAMES,
  DEFAULT_BUCKET_COEFS,
  priceBuckets,
  type BucketCoefs,
  type BucketCounts,
  type BucketName,
} from "../shared/tokens.ts"
import { sessionChains, withSessionLock } from "./session-lock.ts"
import type { StorageLike } from "./state.ts"

/**
 * 按模型学习 13 桶 token 估算系数。
 *
 * 输入：服务端 storage + 模型身份 + 单次真实 usage 观测。
 * 输出：该模型当前生效的系数 + 它来自先验还是学习。
 * 预期：默认值是离线拟合的先验；在线用带掩码与收缩的 RLS 修正，
 *       并维护「先验 vs 学习」两套误差，只有明确更优才切到学习值。
 */

/** 共享层键前缀；后面接归一化后的模型名。 */
export const MODEL_CALIBRATION_PREFIX = "calibration:model:"
/** 精确层键前缀；后面接 `providerID/modelID`。 */
export const CALIBRATION_PREFIX = "calibration:"

const DIM = BUCKET_NAMES.length

/** 学习状态：13 个系数 + 13×13 协方差 + 两套误差。 */
export interface CalibrationState {
  readonly coefs: readonly number[]
  /** 行主序的 13×13 协方差。 */
  readonly p: readonly number[]
  readonly samples: number
  readonly updatedAt: number
  /** 用先验预测时的指数移动平均相对误差。 */
  readonly emaPrior: number
  /** 用学习值预测时的指数移动平均相对误差。 */
  readonly emaLearned: number
  /** 先验预测的相对偏差（估算-真实，负=低估，正=高估）EMA；旧状态缺字段按 0。 */
  readonly biasPrior?: number
  /** 学习值预测的相对偏差 EMA；旧状态缺字段按 0。 */
  readonly biasLearned?: number
  /** 先验预测见过的最小 target/pred 上限比；用于把输出往高估方向抬。 */
  readonly maxRatioPrior?: number
  /** 学习值预测见过的最小 target/pred 上限比；用于把输出往高估方向抬。 */
  readonly maxRatioLearned?: number
  /** 是否是用户手填的系数；手填后立刻生效，第一次观测起交回影子判定。 */
  readonly manual?: boolean
}

/** 系数来自哪里：精确覆盖层、共享学习值，或内置先验。 */
export type CalibrationScope = "exact" | "model" | "default"

/** 生效系数 + 来源层 + 当前是否在用学习值。 */
export interface EffectiveCalibration {
  readonly state: CalibrationState
  readonly scope: CalibrationScope
  /** 实际用于估算的系数：学习未证明更优时就是先验。 */
  readonly coefs: BucketCoefs
  /** 当前生效的是「学习值」还是「先验」。 */
  readonly source: "learned" | "prior"
}

/** 输入：桶名 → 系数的对象；输出：按固定顺序的数组。 */
export function coefsToArray(coefs: BucketCoefs): number[] {
  return BUCKET_NAMES.map((name) => coefs[name])
}

/** 输入：数组；输出：桶名 → 系数的对象；长度不对时退回先验。 */
export function arrayToCoefs(values: readonly number[]): BucketCoefs {
  if (values.length !== DIM) return DEFAULT_BUCKET_COEFS
  const result = {} as Record<BucketName, number>
  for (let index = 0; index < DIM; index += 1) {
    const name = BUCKET_NAMES[index]
    if (name === undefined) continue
    const value = values[index] ?? 0
    result[name] = Number.isFinite(value) && value >= 0 ? value : 0
  }
  return result
}

/** 输入：无；输出：对角协方差。 */
function diagonal(scale: number): number[] {
  const p = new Array<number>(DIM * DIM).fill(0)
  for (let i = 0; i < DIM; i += 1) p[i * DIM + i] = scale
  return p
}

/** 缓存先验数组，避免每次观测或校验重复遍历构造。 */
const PRIOR_ARRAY: readonly number[] = coefsToArray(DEFAULT_BUCKET_COEFS)

/** 无样本时的初始状态：系数等于先验。 */
export const DEFAULT_CALIBRATION: CalibrationState = {
  coefs: PRIOR_ARRAY,
  p: diagonal(1e-9),
  samples: 0,
  updatedAt: 0,
  emaPrior: 0,
  emaLearned: 0,
  biasPrior: 0,
  biasLearned: 0,
  maxRatioPrior: 1,
  maxRatioLearned: 1,
}

/** 遗忘因子：越接近 1 越信任历史。 */
const FORGETTING = 0.99
/** 每步往先验收缩的比例，并按样本数从强到弱。 */
const RIDGE_STRONG = 0.02
const RIDGE_WEAK = 0.002
const RIDGE_RAMP_SAMPLES = 200
/** 小于这个总桶数的请求不参与采样：比例噪声太大。 */
const MIN_SAMPLE_UNITS = 20_000
/** 单次观测偏离预测超过这个比例就丢弃。 */
const MAX_OBSERVATION_SKEW = 0.5
/** 误差 EMA 的权重。 */
const EMA_ALPHA = 0.1
/** 需要这么多样本、并且学习误差比先验低才切换到学习值。 */
const SWITCH_MIN_SAMPLES = 8
const SWITCH_MARGIN = 0.95
/** 缓存有效期。 */
const CACHE_TTL_MS = 5_000

/** 输入：模型名；输出：共享层用的归一化键（去首尾空白 + 小写）。 */
export function normalizeModelName(id: string): string {
  return id.trim().toLowerCase()
}

/** 输入：模型；输出：共享层 storage 键。 */
export function modelCalibrationKey(model: ModelIdentity): string {
  return `${MODEL_CALIBRATION_PREFIX}${normalizeModelName(model.id)}`
}

/** 输入：模型；输出：精确层 storage 键（按提供商区分）。 */
export function calibrationKey(model: ModelIdentity): string {
  return `${CALIBRATION_PREFIX}${model.providerID}/${model.id}`
}

/** 输入：任意值；输出：合法数字或 undefined。 */
function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

/** 输入：任意值；输出：长度正确的有限数数组或 undefined。 */
function readNumbers(value: unknown, length: number): number[] | undefined {
  if (!Array.isArray(value) || value.length !== length) return undefined
  const out: number[] = []
  for (const item of value) {
    const number = readNumber(item)
    if (number === undefined) return undefined
    out.push(number)
  }
  return out
}

/** 输入：storage 里的原始值；输出：合法状态；缺字段或越界返回 undefined。 */
export function parseCalibration(value: unknown): CalibrationState | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const coefs = readNumbers(record["coefs"], DIM)
  const p = readNumbers(record["p"], DIM * DIM)
  const samples = readNumber(record["samples"])
  const updatedAt = readNumber(record["updatedAt"])
  const emaPrior = readNumber(record["emaPrior"])
  const emaLearned = readNumber(record["emaLearned"])
  if (
    coefs === undefined ||
    p === undefined ||
    samples === undefined ||
    updatedAt === undefined ||
    emaPrior === undefined ||
    emaLearned === undefined
  ) {
    return undefined
  }
  return {
    coefs,
    p,
    samples,
    updatedAt,
    emaPrior,
    emaLearned,
    // 旧状态没有偏差字段：显式补 0，允许后续观测积累出方向。
    biasPrior: readNumber(record["biasPrior"]) ?? 0,
    biasLearned: readNumber(record["biasLearned"]) ?? 0,
    maxRatioPrior: upperRatio(readNumber(record["maxRatioPrior"])),
    maxRatioLearned: upperRatio(readNumber(record["maxRatioLearned"])),
    ...(record["manual"] === true ? { manual: true } : {}),
  }
}

/** 输入：任意值；输出：>=1 的上限比；缺失/坏值按 1。 */
function upperRatio(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 1 ? value : 1
}

/** 输入：系数 + 上限比；输出：只放大不缩小的系数。 */
function scaleCoefs(coefs: BucketCoefs, ratio: number): BucketCoefs {
  if (ratio <= 1) return coefs
  const out = {} as Record<BucketName, number>
  for (const name of BUCKET_NAMES) out[name] = coefs[name] * ratio
  return out
}

/** 输入：先验值；输出：该维的合法区间；预期：允许 grow 到两倍多、缩到一半以下。 */
function bandOf(prior: number): { readonly lo: number; readonly hi: number } {
  if (prior <= 0) return { lo: 0, hi: 0.6 }
  return { lo: Math.max(0, prior * 0.5 - 0.05), hi: prior * 2 + 0.1 }
}

/** 缓存最大条目数，防止多模型长期运行占用过多内存。 */
const MAX_CACHE_ENTRIES = 128

/** 缓存：键是 `provider/model`。 */
const cache = new Map<string, { readonly at: number; readonly normalizedModel: string; readonly value: EffectiveCalibration }>()

/** 输入：模型；输出：缓存里的生效值（可能过期）。 */
function cached(model: ModelIdentity): EffectiveCalibration | undefined {
  const key = calibrationKey(model)
  const hit = cache.get(key)
  if (hit === undefined) return undefined
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(key)
    return undefined
  }
  return hit.value
}

/** 输入：模型 + 生效值；输出：无；预期：按 LRU 刷新缓存并限制容量上限。 */
function remember(model: ModelIdentity, value: EffectiveCalibration): void {
  const key = calibrationKey(model)
  cache.delete(key)
  cache.set(key, { at: Date.now(), normalizedModel: normalizeModelName(model.id), value })
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

/**
 * 输入：模型 + 是否同时失效共享层。
 * 输出：无。
 * 预期：精确层改动只失效本键；共享层改动同时失效所有同名模型缓存，避免跨 provider 读到旧值。
 */
function invalidateCache(model: ModelIdentity, includeShared: boolean): void {
  cache.delete(calibrationKey(model))
  if (!includeShared) return
  const target = normalizeModelName(model.id)
  for (const [key, entry] of cache) {
    if (entry.normalizedModel === target) cache.delete(key)
  }
}

/** 校准待写状态的合并延迟；毫秒。 */
const WRITE_FLUSH_DELAY_MS = 1_000

/** 每个 storage 实例的待写层；写入合并后按 key 覆盖，只有最新状态有意义。 */
interface PendingWrites {
  readonly layers: Map<string, CalibrationState>
  timer: ReturnType<typeof setTimeout> | undefined
}

const pendingWrites = new WeakMap<StorageLike, PendingWrites>()

/** 输入：storage；输出：待写容器（按需创建）。 */
function pendingFor(storage: StorageLike): PendingWrites {
  let pending = pendingWrites.get(storage)
  if (pending === undefined) {
    pending = { layers: new Map<string, CalibrationState>(), timer: undefined }
    pendingWrites.set(storage, pending)
  }
  return pending
}

/** 输入：storage + 待写容器；输出：无；预期：已有定时器时不重复排期。 */
function scheduleFlush(storage: StorageLike, pending: PendingWrites): void {
  if (pending.timer !== undefined) return
  pending.timer = setTimeout(() => {
    pending.timer = undefined
    void flushCalibration(storage)
  }, WRITE_FLUSH_DELAY_MS)
  pending.timer.unref()
}

/** 输入：storage + 键 + 状态；输出：无；预期：留在内存，同键后写覆盖前写。 */
function stageLayer(storage: StorageLike, key: string, state: CalibrationState): void {
  const pending = pendingFor(storage)
  pending.layers.set(key, state)
  scheduleFlush(storage, pending)
}

/** 输入：storage + 键；输出：尚未落盘的状态；没有时 undefined。 */
function stagedLayer(storage: StorageLike, key: string): CalibrationState | undefined {
  return pendingWrites.get(storage)?.layers.get(key)
}

/**
 * 输入：storage。
 * 输出：无。
 * 预期：把内存里所有待写校准状态落盘；期间被覆盖的键保留新值等待下一轮。
 */
export async function flushCalibration(storage: StorageLike): Promise<void> {
  const pending = pendingWrites.get(storage)
  if (pending === undefined) return
  if (pending.timer !== undefined) {
    clearTimeout(pending.timer)
    pending.timer = undefined
  }
  const entries = [...pending.layers.entries()]
  await Promise.all(
    entries.map(async ([key, state]) => {
      try {
        await storage.set(key, state as unknown as Parameters<StorageLike["set"]>[1])
      } catch {
        // best effort：写失败保留内存值，下次 flush 再试
        return
      }
      if (pending.layers.get(key) === state) pending.layers.delete(key)
    }),
  )
}

/** 输入：storage；输出：无；预期：覆盖写/删除前先落掉所有待写状态，避免旧值回写。 */
async function flushStaged(storage: StorageLike): Promise<void> {
  if (pendingWrites.get(storage) === undefined) return
  await flushCalibration(storage)
}

/** 输入：storage + 键；输出：解析后的状态；待写层优先，读盘失败返回 undefined。 */
async function readLayer(storage: StorageLike, key: string): Promise<CalibrationState | undefined> {
  const staged = stagedLayer(storage, key)
  if (staged !== undefined) return staged
  try {
    return parseCalibration(await storage.get(key))
  } catch {
    return undefined
  }
}

/**
 * 输入：状态。
 * 输出：实际应当用于估算的系数 + 来源。
 * 预期：样本不足或学习误差不优于先验时用先验，保证「学坏了退回先验」。
 */
export function effectiveCoefsOf(state: CalibrationState): {
  readonly coefs: BucketCoefs
  readonly source: "learned" | "prior"
} {
  const learned = arrayToCoefs(state.coefs)
  const usable =
    state.manual === true ||
    (state.samples >= SWITCH_MIN_SAMPLES &&
      state.emaLearned > 0 &&
      state.emaPrior > 0 &&
      state.emaLearned < state.emaPrior * SWITCH_MARGIN)
  if (usable) {
    return {
      coefs: scaleCoefs(learned, upperRatio(state.maxRatioLearned)),
      source: "learned",
    }
  }
  return {
    coefs: scaleCoefs(DEFAULT_BUCKET_COEFS, upperRatio(state.maxRatioPrior)),
    source: "prior",
  }
}

/** 输入：状态 + 来源层；输出：生效值。 */
function toEffective(state: CalibrationState, scope: CalibrationScope): EffectiveCalibration {
  const { coefs, source } = effectiveCoefsOf(state)
  return { state, scope, coefs, source }
}

/**
 * 输入：storage + 模型。
 * 输出：生效值 + 来源层。
 * 预期：精确覆盖优先；其次共享层；都没有就是先验。
 */
export async function loadEffectiveCalibration(
  storage: StorageLike,
  model: ModelIdentity,
): Promise<EffectiveCalibration> {
  const hit = cached(model)
  if (hit !== undefined) return hit
  const exact = await readLayer(storage, calibrationKey(model))
  if (exact !== undefined) {
    const value = toEffective(exact, "exact")
    remember(model, value)
    return value
  }
  const shared = await readLayer(storage, modelCalibrationKey(model))
  const value = shared === undefined ? toEffective(DEFAULT_CALIBRATION, "default") : toEffective(shared, "model")
  remember(model, value)
  return value
}

/** 输入：storage + 模型；输出：生效状态（读不到就是先验状态）。 */
export async function loadCalibration(storage: StorageLike, model: ModelIdentity): Promise<CalibrationState> {
  return (await loadEffectiveCalibration(storage, model)).state
}

/** 输入：storage + 模型；输出：实际用于估算的系数。 */
export async function calibrationCoefs(storage: StorageLike, model: ModelIdentity): Promise<BucketCoefs> {
  return (await loadEffectiveCalibration(storage, model)).coefs
}

/** 两层原始快照；精确层没有记录时不带该字段。 */
export interface CalibrationLayers {
  readonly model: CalibrationState
  readonly exact?: CalibrationState
}

/** 输入：storage + 模型；输出：共享层与精确层各自的原始值。 */
export async function loadCalibrationLayers(
  storage: StorageLike,
  model: ModelIdentity,
): Promise<CalibrationLayers> {
  const shared = await readLayer(storage, modelCalibrationKey(model))
  const exact = await readLayer(storage, calibrationKey(model))
  return {
    model: shared ?? DEFAULT_CALIBRATION,
    ...(exact === undefined ? {} : { exact }),
  }
}

/** 输入：storage + 键 + 状态；输出：无；预期：写盘并让缓存失效，失败静默。 */
async function writeLayer(storage: StorageLike, key: string, state: CalibrationState): Promise<void> {
  try {
    await storage.set(key, state as unknown as Parameters<StorageLike["set"]>[1])
  } catch {
    // best effort：写不进去只影响下次启动后的系数
  }
}

/** 单次观测：提示词的桶计数 + provider 报告的真实 prompt token。 */
export interface CalibrationSample {
  readonly buckets: BucketCounts
  /** 真实 prompt token（input + cache.read + cache.write）。 */
  readonly realTokens: number
  /** 媒体那部分已经按表格估算过的 token；不参与回归。 */
  readonly mediaTokens: number
}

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

/** 手动写入的目标层：共享层或某家提供商的精确层。 */
export type WritableScope = "exact" | "model"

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

/** 重置目标层：精确层、共享层，或两层都清。 */
export type ResetScope = WritableScope | "all"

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
