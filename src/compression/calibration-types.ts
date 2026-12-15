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
  /** 先验预测见过的目标/预测上界比；随安全观测衰减，仅干净观测更新。 */
  readonly maxRatioPrior?: number
  /** 学习值预测见过的目标/预测上界比；随安全观测衰减，仅干净观测更新。 */
  readonly maxRatioLearned?: number
  /** 上界机制版本；旧版（无此字段）的持久化上界可能被脏观测永久抬高，解析时重置。 */
  readonly boundVersion?: number
  /** 是否是用户手填的系数；手填后立刻生效，第一次观测起交回影子判定。 */
  readonly manual?: boolean
  /**
   * ACI 乘性安全因子 m_t（Layer 2）：恒 >= 1，随状态按模型隔离落盘。
   * 低估时立即上跳、安全时缓慢衰减回 1；旧状态缺字段按 1。
   */
  readonly safetyFactor?: number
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

/** 冷启动每维系数不确定度的相对标准差（相对先验系数）。 */
export const INITIAL_REL_STD = 0.2
/** 先验为 0 的维度在初始协方差里的绝对标准差地板。 */
export const INITIAL_ABS_STD_FLOOR = 0.02
/** UCB 分位数：单侧约 99.4% 对应 2.5，取保守值。 */
export const UCB_Z = 2.5
/** 观测噪声相对地板：sigma = max(SIGMA_FLOOR_TOKENS, SIGMA_REL * 均值预测)。 */
export const SIGMA_REL = 0.02
export const SIGMA_FLOOR_TOKENS = 16
/** 低估观测的 RLS 权重（Pinball 非对称）：低估权重、高估权重 1。 */
export const UNDER_WEIGHT = 15
/** 安全观测时安全因子向 1 衰减的保留率（每步乘 0.95）。 */
export const SAFETY_DECAY = 0.95
/** 低估上跳时预留的相对余量。 */
export const SAFETY_EPS = 0.02

/**
 * 输入：无。
 * 输出：初始协方差（对角）。
 * 预期：每维方差 = 「先验的 20%」²（先验为 0 的维度取 (0.02)² 地板），
 *       使冷启动单桶方向的预测标准差约为预测值的 20%，UCB 余量随观测按 O(1/n) 收紧。
 */
function initialCovariance(): number[] {
  const p = new Array<number>(DIM * DIM).fill(0)
  for (let i = 0; i < DIM; i += 1) {
    const prior = PRIOR_ARRAY[i] ?? 0
    const std = prior > 0 ? prior * INITIAL_REL_STD : INITIAL_ABS_STD_FLOOR
    p[i * DIM + i] = std * std
  }
  return p
}

/** 上界机制版本：v2 起脏观测整条忽略，且上界随安全观测衰减。 */
export const BOUND_VERSION = 2

/** 缓存先验数组，避免每次观测或校验重复遍历构造。 */
export const PRIOR_ARRAY: readonly number[] = coefsToArray(DEFAULT_BUCKET_COEFS)

/** 无样本时的初始状态：系数等于先验。 */
export const DEFAULT_CALIBRATION: CalibrationState = {
  coefs: PRIOR_ARRAY,
  p: initialCovariance(),
  samples: 0,
  updatedAt: 0,
  emaPrior: 0,
  emaLearned: 0,
  biasPrior: 0,
  biasLearned: 0,
  maxRatioPrior: 1,
  maxRatioLearned: 1,
  boundVersion: BOUND_VERSION,
  safetyFactor: 1,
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
  // 旧版（无 boundVersion）的 maxRatio/safetyFactor 可能在脏观测结算时被永久抬高；
  // 迁移时丢弃这两个上界、保留学习系数与样本，让后续干净观测重新建立保守余量。
  const currentBounds = record["boundVersion"] === BOUND_VERSION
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
    maxRatioPrior: currentBounds ? upperRatio(readNumber(record["maxRatioPrior"])) : 1,
    maxRatioLearned: currentBounds ? upperRatio(readNumber(record["maxRatioLearned"])) : 1,
    boundVersion: BOUND_VERSION,
    // 旧状态没有安全因子：按 1（Layer 2 刚上线时的冷启动值）。
    safetyFactor: currentBounds ? safetyFactorOf(readNumber(record["safetyFactor"])) : 1,
    ...(record["manual"] === true ? { manual: true } : {}),
  }
}

/** 输入：任意值；输出：合法安全因子（>=1 的有限数）；缺失/坏值按 1。 */
export function safetyFactorOf(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value >= 1 ? value : 1
}

/**
 * 输入：行主序协方差 P（DIM×DIM）+ 向量 x（长度 DIM）。
 * 输出：x^T P x；结果小于 0（数值噪声）时按 0。
 * 预期：只遍历 x 非零的下标子矩阵，避免每次预测付出完整 DIM²。
 */
export function quadraticForm(p: readonly number[], x: readonly number[]): number {
  let total = 0
  for (let i = 0; i < DIM; i += 1) {
    const xi = x[i] ?? 0
    if (xi === 0) continue
    let row = 0
    for (let j = 0; j < DIM; j += 1) {
      const xj = x[j] ?? 0
      if (xj !== 0) row += (p[i * DIM + j] ?? 0) * xj
    }
    total += xi * row
  }
  return total > 0 ? total : 0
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

/**
 * Layer 0 前缀锚：某会话已发送前缀的真实 token（provider ground truth）。
 *
 * 输入：会话/模型键、指纹、消息数、桶计数、媒体 token、真实总 token。
 * 输出：锚快照（桶计数深拷贝，与调用方后续修改脱钩）。
 * 预期：后续估算只跑「当前 − 锚」的增量；前缀被改写/收缩/压缩后立即作废。
 */
export interface PrefixAnchor {
  readonly sessionID: string
  readonly modelKey: string
  readonly fingerprint: string
  readonly messageCount: number
  readonly buckets: BucketCounts
  readonly mediaTokens: number
  /** 前缀真实总 token（文本 + 媒体），来自 provider usage。 */
  readonly anchorTokens: number
  /** 前缀文本部分真实 token = anchorTokens − mediaTokens。 */
  readonly anchorTextTokens: number
  /** 锚定时刻的硬顶（可选）；增量硬顶 = 当前硬顶 − 该值。 */
  readonly hardCeiling?: number
}

/**
 * 输入：片段序列。
 * 输出：FNV-1a 32 位指纹（hex）。
 * 预期：每片段带长度前缀，「ab|cd」与「abc|d」不碰撞；同序列恒同指纹。
 */
export function prefixFingerprint(parts: readonly string[]): string {
  let hash = 0x811c9dc5
  const mix = (text: string): void => {
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i)
      hash = Math.imul(hash, 0x01000193)
    }
  }
  for (const part of parts) {
    mix(part.length.toString() + ":")
    mix(part)
  }
  return (hash >>> 0).toString(16).padStart(8, "0")
}

/**
 * 输入：桶计数 + 消息数。
 * 输出：桶级指纹（各桶计数与消息数拼接后哈希）。
 * 预期：桶总数不变的纯文本换字测不出来文档化在锚校验里；以桶/计数变化为失效信号。
 */
export function fingerprintOfBuckets(buckets: BucketCounts, messageCount: number): string {
  return prefixFingerprint([
    BUCKET_NAMES.map((name) => name + "=" + String(buckets[name])).join(","),
    String(messageCount),
  ])
}

/** 输入：锚所需的原始字段；输出：锚快照（桶计数深拷贝）。 */
export function createPrefixAnchor(input: {
  readonly sessionID: string
  readonly modelKey: string
  readonly fingerprint: string
  readonly messageCount: number
  readonly buckets: BucketCounts
  readonly mediaTokens: number
  readonly anchorTokens: number
  readonly hardCeiling?: number
}): PrefixAnchor {
  const mediaTokens = Math.max(0, Math.floor(input.mediaTokens))
  const anchorTokens = Math.max(mediaTokens, Math.floor(input.anchorTokens))
  return {
    sessionID: input.sessionID,
    modelKey: input.modelKey,
    fingerprint: input.fingerprint,
    messageCount: Math.max(0, Math.floor(input.messageCount)),
    buckets: { ...input.buckets },
    mediaTokens,
    anchorTokens,
    anchorTextTokens: anchorTokens - mediaTokens,
    ...(input.hardCeiling === undefined ? {} : { hardCeiling: input.hardCeiling }),
  }
}

/**
 * 输入：锚 + 当前桶计数/消息数/媒体 token（指纹可选）。
 * 输出：增量桶计数与媒体增量；锚失效时 undefined。
 * 预期：任一桶减少、消息数减少、媒体减少或指纹不符都判失效（含压缩后历史变短）。
 */
export function deltaFromAnchor(
  anchor: PrefixAnchor,
  current: {
    readonly buckets: BucketCounts
    readonly messageCount: number
    readonly mediaTokens: number
    readonly fingerprint?: string
  },
): { readonly buckets: BucketCounts; readonly mediaTokens: number } | undefined {
  if (current.fingerprint !== undefined && current.fingerprint !== anchor.fingerprint) return undefined
  if (current.messageCount < anchor.messageCount) return undefined
  if (current.mediaTokens < anchor.mediaTokens) return undefined
  const buckets = { ...anchor.buckets }
  for (const name of BUCKET_NAMES) {
    const delta = current.buckets[name] - anchor.buckets[name]
    if (delta < 0) return undefined
    buckets[name] = delta
  }
  return { buckets, mediaTokens: current.mediaTokens - anchor.mediaTokens }
}
