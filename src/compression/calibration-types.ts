import type { ModelIdentity } from "../shared/settings.ts"
import {
  BUCKET_NAMES,
  DEFAULT_BUCKET_COEFS,
  type BucketCoefs,
  type BucketCounts,
  type BucketName,
} from "../shared/tokens.ts"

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

export const DIM = BUCKET_NAMES.length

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
export const PRIOR_ARRAY: readonly number[] = coefsToArray(DEFAULT_BUCKET_COEFS)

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
export const FORGETTING = 0.99
/** 每步往先验收缩的比例，并按样本数从强到弱。 */
export const RIDGE_STRONG = 0.02
export const RIDGE_WEAK = 0.002
export const RIDGE_RAMP_SAMPLES = 200
/** 小于这个总桶数的请求不参与采样：比例噪声太大。 */
export const MIN_SAMPLE_UNITS = 20_000
/** 单次观测偏离预测超过这个比例就丢弃。 */
export const MAX_OBSERVATION_SKEW = 0.5
/** 误差 EMA 的权重。 */
export const EMA_ALPHA = 0.1
/** 需要这么多样本、并且学习误差比先验低才切换到学习值。 */
export const SWITCH_MIN_SAMPLES = 8
export const SWITCH_MARGIN = 0.95
/** 缓存有效期。 */
export const CACHE_TTL_MS = 5_000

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
export function upperRatio(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 1 ? value : 1
}

/** 输入：系数 + 上限比；输出：只放大不缩小的系数。 */
export function scaleCoefs(coefs: BucketCoefs, ratio: number): BucketCoefs {
  if (ratio <= 1) return coefs
  const out = {} as Record<BucketName, number>
  for (const name of BUCKET_NAMES) out[name] = coefs[name] * ratio
  return out
}

/** 输入：先验值；输出：该维的合法区间；预期：允许 grow 到两倍多、缩到一半以下。 */
export function bandOf(prior: number): { readonly lo: number; readonly hi: number } {
  if (prior <= 0) return { lo: 0, hi: 0.6 }
  return { lo: Math.max(0, prior * 0.5 - 0.05), hi: prior * 2 + 0.1 }
}

/** 两层原始快照；精确层没有记录时不带该字段。 */
export interface CalibrationLayers {
  readonly model: CalibrationState
  readonly exact?: CalibrationState
}

/** 单次观测：提示词的桶计数 + provider 报告的真实 prompt token。 */
export interface CalibrationSample {
  readonly buckets: BucketCounts
  /** 真实 prompt token（input + cache.read + cache.write）。 */
  readonly realTokens: number
  /** 媒体那部分已经按表格估算过的 token；不参与回归。 */
  readonly mediaTokens: number
}

/** 手动写入的目标层：共享层或某家提供商的精确层。 */
export type WritableScope = "exact" | "model"

/** 重置目标层：精确层、共享层，或两层都清。 */
export type ResetScope = WritableScope | "all"
