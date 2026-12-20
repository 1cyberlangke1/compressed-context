import type { Plugin } from "@opencode/plugin"

import {
  EFFECTIVE_WINDOW_KEY,
  RESOLVED_WINDOW_KEY,
  effectiveWindowKey,
  effectiveWindowModelKey,
  resolvedWindowKey,
  windowKey,
} from "./settings.ts"
import type { StorageLike } from "./state.ts"
import type { ModelRefLike } from "./summarize.ts"

/** 模型原生窗口内存缓存时长（毫秒）。 */
const LIMIT_TTL = 60_000

/** 模型原生窗口内存缓存上限，防止多模型长期驻留。 */
const MAX_LIMIT_CACHE_ENTRIES = 128

/** 单 storage 实例最多缓存多少个窗口键的已写入值，用于跳过无变化落盘。 */
const MAX_WRITE_CACHE_KEYS = 512

const limitCache = new Map<string, { readonly at: number; readonly limit: number }>()

/** 按 storage 实例隔离的「最近写入值」缓存，避免每次请求重复把相同窗口值写进 SQLite。 */
const writtenValues = new WeakMap<StorageLike, Map<string, string | number>>()

/** 输入：storage；输出：该 storage 对应的写入值缓存。 */
function writeCacheFor(storage: StorageLike): Map<string, string | number> {
  let map = writtenValues.get(storage)
  if (map === undefined) {
    map = new Map<string, string | number>()
    writtenValues.set(storage, map)
  }
  return map
}

/**
 * 输入：storage + 键 + 值。
 * 输出：无。
 * 预期：值与该 storage 上一次写入一致时直接跳过 `storage.set`；变化时落盘并按 LRU 限制缓存大小。
 */
async function setWindowIfChanged(
  storage: StorageLike,
  key: string,
  value: string | number,
): Promise<void> {
  const cache = writeCacheFor(storage)
  if (cache.get(key) === value) return
  await storage.set(key, value)
  cache.delete(key)
  cache.set(key, value)
  while (cache.size > MAX_WRITE_CACHE_KEYS) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

/**
 * 输入：storage + sessionID。
 * 输出：无。
 * 预期：会话删除时清除该会话的窗口写盘缓存，避免复用同 sessionID 时跳过重建。
 */
export function clearWindowWriteCache(storage: StorageLike, sessionID: string): void {
  const cache = writtenValues.get(storage)
  if (cache === undefined) return
  cache.delete(resolvedWindowKey(sessionID))
  cache.delete(effectiveWindowKey(sessionID))
  cache.delete(effectiveWindowModelKey(sessionID))
}

/**
 * 输入：storage + sessionID + 可选当前模型。
 * 输出：最近一次解析到的「生效窗口」；没有或已换模型则返回 undefined。
 * 预期：`resolveLimit` 把 min(设置, 原生) 写进会话级键，这里只读结果。
 */
export async function effectiveLimit(
  storage: Plugin.Context["storage"],
  sessionID: string,
  model?: { readonly providerID: string; readonly id: string },
): Promise<number | undefined> {
  // 换了模型就丢掉旧窗口：否则会拿上一个模型的窗口判当前会话的预算。
  if (model !== undefined) {
    const owner = await storage.get(effectiveWindowModelKey(sessionID))
    if (typeof owner === "string" && owner !== `${model.providerID}/${model.id}`) return undefined
  }
  const scoped = await storage.get(effectiveWindowKey(sessionID))
  if (typeof scoped === "number" && scoped > 0) return scoped
  const stored = await storage.get(EFFECTIVE_WINDOW_KEY)
  return typeof stored === "number" && stored > 0 ? stored : undefined
}

/** 输入：插件上下文 + 模型标识 + 窗口；输出：无；预期：变化时写进 storage 供 TUI 读取，失败不影响压缩。 */
async function rememberWindow(
  ctx: Plugin.Context,
  providerID: string,
  modelID: string,
  limit: number,
  sessionID?: string,
): Promise<void> {
  try {
    await setWindowIfChanged(ctx.storage, windowKey(providerID, modelID), limit)
    if (sessionID === undefined) {
      await setWindowIfChanged(ctx.storage, RESOLVED_WINDOW_KEY, limit)
      return
    }
    await setWindowIfChanged(ctx.storage, resolvedWindowKey(sessionID), limit)
  } catch {
    // best effort：写不进去只影响 TUI 显示
  }
}

/**
 * 输入：设置 + 模型 + 可选会话 ID。
 * 输出：实际使用的窗口大小。
 * 预期：数字设置是上限，取 min(设置, 原生)；auto 直接用原生值。
 *       相同窗口值不重复写盘，显著减少高频 context 请求下的 SQLite 写入。
 */
export async function resolveLimit(
  ctx: Plugin.Context,
  model: ModelRefLike,
  setting: "auto" | number,
  sessionID?: string,
): Promise<number | undefined> {
  const key = `${model.providerID}/${model.id}`
  const cached = limitCache.get(key)
  let native = cached !== undefined && Date.now() - cached.at < LIMIT_TTL ? cached.limit : undefined
  if (native === undefined) {
    try {
      const result = await ctx.model.list()
      const info = result.data.find((item) => item.providerID === model.providerID && item.id === model.id)
      const limit = info?.limit.context
      if (typeof limit === "number" && Number.isFinite(limit) && limit > 0) {
        native = limit
        limitCache.delete(key)
        limitCache.set(key, { at: Date.now(), limit })
        while (limitCache.size > MAX_LIMIT_CACHE_ENTRIES) {
          const oldest = limitCache.keys().next().value
          if (oldest === undefined) break
          limitCache.delete(oldest)
        }
        await rememberWindow(ctx, model.providerID, model.id, limit, sessionID)
      }
    } catch {
      // 原生窗口解析失败：数字设置仍可单独使用
    }
  }
  const effective = setting === "auto" ? native : native === undefined ? setting : Math.min(setting, native)
  if (typeof effective === "number" && Number.isFinite(effective) && effective > 0) {
    try {
      if (sessionID === undefined) {
        await setWindowIfChanged(ctx.storage, EFFECTIVE_WINDOW_KEY, effective)
      } else {
        await setWindowIfChanged(ctx.storage, effectiveWindowKey(sessionID), effective)
        // 记下这个窗口是给哪个模型算的：换模型后旧值不能继续用来判预算。
        await setWindowIfChanged(ctx.storage, effectiveWindowModelKey(sessionID), `${model.providerID}/${model.id}`)
      }
    } catch {
      // best effort：写不进去只影响 step.ended 兜底
    }
  }
  return effective
}
