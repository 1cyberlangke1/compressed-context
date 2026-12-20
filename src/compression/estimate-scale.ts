import { sessionChains, withSessionLock } from "./session-lock.ts"
import type { StorageLike } from "./state.ts"

/** 自适应倍率下限：不缩放，永不把估算压到原始 13 桶以下。 */
export const SCALE_FACTOR_MIN = 1
/** 自适应倍率硬上限：覆盖所有被接受的观测（<=3x），同时防止脏观测带飞。 */
export const SCALE_FACTOR_MAX = 3
/** 安全观测时倍率向 1 回落的保留系数。 */
export const SCALE_DECAY = 0.95
/** 真实/估算超过这个比值视为脏观测，整条忽略（旧事故是 4.55x）。 */
export const MAX_OBSERVATION_RATIO = 3

export const SCALE_MODEL_PREFIX = "estimate:scale:model:"
export const SCALE_EXACT_PREFIX = "estimate:scale:"

export interface ScaleState {
  readonly version: 1
  readonly factor: number
  readonly samples: number
  readonly updatedAt: number
}

export interface EffectiveScale {
  readonly factor: number
  readonly scope: "exact" | "model" | "default"
  readonly state?: ScaleState
}

export interface ModelIdentityLike {
  readonly providerID: string
  readonly id: string
}

/** 输入：模型名；输出：共享层归一化名字（去首尾空白 + 小写）。 */
export function normalizeScaleModelName(id: string): string {
  return id.trim().toLowerCase()
}

/** 输入：模型；输出：全局共享层 storage 键。 */
export function modelScaleKey(model: ModelIdentityLike): string {
  return `${SCALE_MODEL_PREFIX}${normalizeScaleModelName(model.id)}`
}

/** 输入：模型；输出：特定供应商层 storage 键。 */
export function exactScaleKey(model: ModelIdentityLike): string {
  return `${SCALE_EXACT_PREFIX}${model.providerID}/${model.id}`
}

/** 输入：任意值；输出：合法状态或 undefined。预期：越界倍率（如旧 4.55x 状态）一律拒绝。 */
export function parseScaleState(value: unknown): ScaleState | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record["version"] !== 1) return undefined
  const factor = record["factor"]
  const samples = record["samples"]
  const updatedAt = record["updatedAt"]
  if (
    typeof factor !== "number" ||
    !Number.isFinite(factor) ||
    factor < SCALE_FACTOR_MIN ||
    factor > SCALE_FACTOR_MAX ||
    typeof samples !== "number" ||
    !Number.isFinite(samples) ||
    samples < 0 ||
    typeof updatedAt !== "number" ||
    !Number.isFinite(updatedAt)
  ) {
    return undefined
  }
  return { version: 1, factor, samples: Math.floor(samples), updatedAt }
}

/**
 * 输入：当前倍率 + 本次请求的本地估算/真实 prompt token。
 * 输出：新的保守倍率；不可信或不该学习的观测返回 undefined。
 * 预期：低估时立即抬到 `真实/估算` 且覆盖所有可接受观测（最高 3x）；
 *       高估时向 1 缓慢回落但不低于 1、也不低于本次观测所需倍率；
 *       脏观测（>3x、非正）整条忽略。
 */
export function computeScaleUpdate(
  currentFactor: number,
  baseTokens: number,
  realTokens: number,
): number | undefined {
  if (
    !Number.isFinite(currentFactor) ||
    !Number.isFinite(baseTokens) ||
    !Number.isFinite(realTokens) ||
    baseTokens <= 0 ||
    realTokens <= 0
  ) {
    return undefined
  }
  const observedRatio = realTokens / baseTokens
  if (!Number.isFinite(observedRatio) || observedRatio <= 0 || observedRatio > MAX_OBSERVATION_RATIO) {
    return undefined
  }
  const current = Math.min(SCALE_FACTOR_MAX, Math.max(SCALE_FACTOR_MIN, currentFactor))
  const required = Math.min(SCALE_FACTOR_MAX, Math.max(SCALE_FACTOR_MIN, observedRatio))
  if (required > current) return required
  return Math.max(
    SCALE_FACTOR_MIN,
    required,
    SCALE_FACTOR_MIN + (current - SCALE_FACTOR_MIN) * SCALE_DECAY,
  )
}

/** 输入：13 桶原始总量 + 倍率；输出：夹紧倍率后向上取整的最终估算总量。 */
export function applyScaleTokens(total: number, factor: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0
  const safeFactor = Number.isFinite(factor) ? factor : 1
  const clamped = Math.min(SCALE_FACTOR_MAX, Math.max(SCALE_FACTOR_MIN, safeFactor))
  return Math.ceil(total * clamped)
}

/** 输入：storage + 模型；输出：生效倍率与来源层。预期：精确层 > 全局层 > 默认 1。 */
export async function loadEffectiveScale(
  storage: StorageLike,
  model: ModelIdentityLike,
): Promise<EffectiveScale> {
  try {
    const exact = parseScaleState(await storage.get(exactScaleKey(model)))
    if (exact !== undefined) {
      return { factor: exact.factor, scope: "exact", state: exact }
    }
    const shared = parseScaleState(await storage.get(modelScaleKey(model)))
    if (shared !== undefined) {
      return { factor: shared.factor, scope: "model", state: shared }
    }
  } catch {
    // storage 读取失败时回落到默认 1，不影响主请求。
  }
  return { factor: SCALE_FACTOR_MIN, scope: "default" }
}

const chains = sessionChains(Symbol.for("compressed-context.estimate-scale-chains"))

/**
 * 输入：storage + 模型 + 本次请求观测。
 * 输出：写盘后的新倍率；跳过时 undefined。
 * 预期：按模型名串行读改写；优先更新已存在的精确供应商层，否则写全局共享层；
 *       新状态只覆盖同一层，不把旧层 4.55x 之类的脏值读进来。
 */
export async function recordScaleFeedback(
  storage: StorageLike,
  model: ModelIdentityLike,
  input: {
    readonly baseTokens: number
    readonly realTokens: number
  },
): Promise<number | undefined> {
  return withSessionLock(chains, normalizeScaleModelName(model.id), async () => {
    const effective = await loadEffectiveScale(storage, model)
    const next = computeScaleUpdate(effective.factor, input.baseTokens, input.realTokens)
    if (next === undefined) return undefined
    const state: ScaleState = {
      version: 1,
      factor: next,
      samples: (effective.state?.samples ?? 0) + 1,
      updatedAt: Date.now(),
    }
    const key = effective.scope === "exact" ? exactScaleKey(model) : modelScaleKey(model)
    try {
      await storage.set(key, state as unknown as never)
    } catch {
      // 写盘失败不影响本次请求；下次成功反馈再写入。
    }
    return next
  })
}
