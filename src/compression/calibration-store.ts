import type { ModelIdentity } from "../shared/settings.ts"
import { DEFAULT_BUCKET_COEFS, type BucketCoefs } from "../shared/tokens.ts"
import {
  arrayToCoefs,
  CACHE_TTL_MS,
  calibrationKey,
  DEFAULT_CALIBRATION,
  modelCalibrationKey,
  normalizeModelName,
  parseCalibration,
  scaleCoefs,
  SWITCH_MARGIN,
  SWITCH_MIN_SAMPLES,
  upperRatio,
  type CalibrationLayers,
  type CalibrationScope,
  type CalibrationState,
  type EffectiveCalibration,
} from "./calibration-types.ts"
import type { StorageLike } from "./state.ts"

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
export function invalidateCache(model: ModelIdentity, includeShared: boolean): void {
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
export function stageLayer(storage: StorageLike, key: string, state: CalibrationState): void {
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
export async function flushStaged(storage: StorageLike): Promise<void> {
  if (pendingWrites.get(storage) === undefined) return
  await flushCalibration(storage)
}

/** 输入：storage + 键；输出：解析后的状态；待写层优先，读盘失败返回 undefined。 */
export async function readLayer(storage: StorageLike, key: string): Promise<CalibrationState | undefined> {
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
export async function writeLayer(storage: StorageLike, key: string, state: CalibrationState): Promise<void> {
  try {
    await storage.set(key, state as unknown as Parameters<StorageLike["set"]>[1])
  } catch {
    // best effort：写不进去只影响下次启动后的系数
  }
}
