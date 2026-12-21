import { weakMapEntry } from "../shared/bounded.ts"
import { sessionChains, withSessionLock } from "./session-lock.ts"
import type { StorageLike } from "./state.ts"

/** 自适应倍率下限：不缩放，永不把估算压到原始 13 桶以下。 */
export const SCALE_FACTOR_MIN = 1
/** 自适应倍率硬上限：覆盖所有被接受的观测（<=3x），同时防止脏观测带飞。 */
export const SCALE_FACTOR_MAX = 3
/** 安全观测时倍率向 1 回落的保留系数。 */
export const SCALE_DECAY = 0.95
/** 真实/估算超过这个比值视为脏观测，整条忽略（旧事故是 4.55x）。 */
const MAX_OBSERVATION_RATIO = 3

const SCALE_MODEL_PREFIX = "estimate:scale:model:"
const SCALE_EXACT_PREFIX = "estimate:scale:"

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
function normalizeScaleModelName(id: string): string {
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
function parseScaleState(value: unknown): ScaleState | undefined {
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

/** 稳态变化阈值：倍率变动小于该值且已有持久化记录时跳过写盘。 */
const SCALE_WRITE_EPSILON = 0.005
/** 向下衰减写盘合并延迟；毫秒。定时器 unref，不阻止进程退出。 */
const SCALE_FLUSH_DELAY_MS = 30_000

interface CachedScaleEntry {
  state: ScaleState
  /** 最近一次已落盘的倍率；未落盘过时 undefined。 */
  persistedFactor: number | undefined
  /** Exact lock key used by recordScaleFeedback (avoids `/` splitting mismatch). */
  lockKey?: string
}

interface PendingScaleWrites {
  readonly dirty: Set<string>
  timer: ReturnType<typeof setTimeout> | undefined
}

const scaleCache = new WeakMap<StorageLike, Map<string, CachedScaleEntry>>()
const pendingScaleWrites = new WeakMap<StorageLike, PendingScaleWrites>()

function cacheFor(storage: StorageLike): Map<string, CachedScaleEntry> {
  return weakMapEntry(scaleCache, storage, () => new Map())
}

function pendingFor(storage: StorageLike): PendingScaleWrites {
  return weakMapEntry(pendingScaleWrites, storage, () => ({ dirty: new Set<string>(), timer: undefined }))
}

function scheduleScaleFlush(storage: StorageLike, pending: PendingScaleWrites): void {
  if (pending.timer !== undefined) return
  pending.timer = setTimeout(() => {
    pending.timer = undefined
    void flushAllScaleFeedback(storage)
  }, SCALE_FLUSH_DELAY_MS)
  pending.timer.unref()
}

/** 输入：storage + 模型；输出：生效倍率与来源层。预期：优先读进程内实时缓存，精确层 > 全局层 > 默认 1。 */
export async function loadEffectiveScale(
  storage: StorageLike,
  model: ModelIdentityLike,
): Promise<EffectiveScale> {
  const cache = cacheFor(storage)
  const exactKey = exactScaleKey(model)
  const cachedExact = cache.get(exactKey)
  if (cachedExact !== undefined) {
    return { factor: cachedExact.state.factor, scope: "exact", state: cachedExact.state }
  }
  const sharedKey = modelScaleKey(model)
  try {
    const exact = parseScaleState(await storage.get(exactKey))
    if (exact !== undefined) {
      cache.set(exactKey, { state: exact, persistedFactor: exact.factor })
      return { factor: exact.factor, scope: "exact", state: exact }
    }
    const cachedShared = cache.get(sharedKey)
    if (cachedShared !== undefined) {
      return { factor: cachedShared.state.factor, scope: "model", state: cachedShared.state }
    }
    const shared = parseScaleState(await storage.get(sharedKey))
    if (shared !== undefined) {
      cache.set(sharedKey, { state: shared, persistedFactor: shared.factor })
      return { factor: shared.factor, scope: "model", state: shared }
    }
  } catch {
    // storage 读取失败时回落到默认 1，不影响主请求。
    const cachedShared = cache.get(sharedKey)
    if (cachedShared !== undefined) {
      return { factor: cachedShared.state.factor, scope: "model", state: cachedShared.state }
    }
  }
  return { factor: SCALE_FACTOR_MIN, scope: "default" }
}

const chains = sessionChains(Symbol.for("compressed-context.estimate-scale-chains"))

function scaleLockKeyFromStorageKey(key: string): string {
  if (key.startsWith(SCALE_MODEL_PREFIX)) return key.slice(SCALE_MODEL_PREFIX.length)
  if (key.startsWith(SCALE_EXACT_PREFIX)) {
    const rest = key.slice(SCALE_EXACT_PREFIX.length)
    const slash = rest.indexOf("/")
    if (slash >= 0) return normalizeScaleModelName(rest.slice(slash + 1))
    return normalizeScaleModelName(rest)
  }
  return key
}

/** 输入：storage；输出：无；预期：把所有待写盘的倍率状态立即落盘。 */
export async function flushAllScaleFeedback(storage: StorageLike): Promise<void> {
  const pending = pendingScaleWrites.get(storage)
  if (pending === undefined) return
  if (pending.timer !== undefined) {
    clearTimeout(pending.timer)
    pending.timer = undefined
  }
  if (pending.dirty.size === 0) return
  const cache = scaleCache.get(storage)
  const keys = [...pending.dirty]
  await Promise.all(
    keys.map(async (key) => {
      const lockKey = cache?.get(key)?.lockKey ?? scaleLockKeyFromStorageKey(key)
      await withSessionLock(chains, lockKey, async () => {
        if (!pending.dirty.has(key)) return
        const entry = cache?.get(key)
        if (entry === undefined) {
          pending.dirty.delete(key)
          return
        }
        const snapshot = entry.state
        try {
          await storage.set(key, snapshot as unknown as never)
          if (entry.state === snapshot) {
            entry.persistedFactor = snapshot.factor
            pending.dirty.delete(key)
          }
        } catch {
          // 写盘失败保留 dirty 标记，下次 flush 再试。
        }
      })
    }),
  )
}

/**
 * 输入：storage + 模型 + 本次请求观测。
 * 输出：新倍率；跳过无效观测时 undefined。
 * 预期：按模型名串行读改写；优先更新已存在的精确供应商层，否则写全局共享层；
 *       新状态立即写入内存缓存；上升尖峰立即落盘，相对已落盘值稳态抖动跳过写盘，向下衰减合并延迟落盘。
 */
export async function recordScaleFeedback(
  storage: StorageLike,
  model: ModelIdentityLike,
  input: {
    readonly baseTokens: number
    readonly realTokens: number
  },
): Promise<number | undefined> {
  const lockKey = normalizeScaleModelName(model.id)
  return withSessionLock(chains, lockKey, async () => {
    const effective = await loadEffectiveScale(storage, model)
    const next = computeScaleUpdate(effective.factor, input.baseTokens, input.realTokens)
    if (next === undefined) return undefined
    const key = effective.scope === "exact" ? exactScaleKey(model) : modelScaleKey(model)
    const cache = cacheFor(storage)
    const existing = cache.get(key)
    const persistedFactor = existing?.persistedFactor
    const state: ScaleState = {
      version: 1,
      factor: next,
      samples: (effective.state?.samples ?? 0) + 1,
      updatedAt: Date.now(),
    }
    // 未落盘且保持默认 1x 时无需建档；已落盘且相对「已落盘倍率」偏差 < 0.005 时跳过写盘（防多步小漂移累积漏写）。
    const skipDiskWrite =
      persistedFactor === undefined
        ? next === SCALE_FACTOR_MIN
        : Math.abs(next - persistedFactor) < SCALE_WRITE_EPSILON
    if (skipDiskWrite) {
      if (next !== effective.factor) {
        if (existing !== undefined) {
          existing.state = state
          existing.lockKey = lockKey
        } else {
          cache.set(key, { state, persistedFactor, lockKey })
        }
      }
      pendingScaleWrites.get(storage)?.dirty.delete(key)
      return next
    }
    const entry: CachedScaleEntry =
      existing !== undefined
        ? ((existing.state = state), (existing.lockKey = lockKey), existing)
        : { state, persistedFactor, lockKey }
    if (existing === undefined) cache.set(key, entry)
    const pending = pendingFor(storage)
    if (persistedFactor === undefined || next > persistedFactor) {
      try {
        await storage.set(key, state as unknown as never)
        entry.persistedFactor = state.factor
        pending.dirty.delete(key)
      } catch {
        // 写盘失败不影响本次请求；保留 dirty 等下次 flush 重试。
        pending.dirty.add(key)
        scheduleScaleFlush(storage, pending)
      }
      return next
    }
    pending.dirty.add(key)
    scheduleScaleFlush(storage, pending)
    return next
  })
}
