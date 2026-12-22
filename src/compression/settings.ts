import { setBounded } from "../shared/bounded.ts"
import type { Plugin } from "@opencode/plugin"

import {
  SERVER_SETTINGS_SPEC,
  normalizeModelOverrides,
  normalizeSettings,
  parseStrictRecord,
  pruneModelOverride,
  resolveForModel,
  settingsDefaults,
  type CompressionSettings,
  type ModelOverride,
  type Settings,
} from "../shared/settings.ts"
import { resolveConfigFiles } from "../shared/config-paths.ts"
import { diffConfig, diffRemovedPaths, nearestExistingConfig, readMergedConfig, removeConfigValues, writeConfigValues } from "./config-file.ts"
import type { ConfigReadResult } from "./config-file.ts"

/** 设置读取缓存有效期；文件改动最迟一秒内可见，保存路径会主动失效。 */
const CONFIG_CACHE_MS = 1000
/** 设置读取缓存最大条目数，防止多目录长期驻留。 */
const MAX_CONFIG_CACHE_ENTRIES = 32

interface CachedConfigEntry {
  readonly at: number
  readonly result: ConfigReadResult
  readonly settings: Settings
  readonly serverSettings: ServerSettings
}

/** 路径列表 → 缓存条目（含已归一化 Settings 与解析后的 ServerSettings）。 */
const configCache = new Map<string, CachedConfigEntry>()

/** 清空配置读取缓存，让随后的读取强制从磁盘重新解析。 */
export function clearConfigCache(): void {
  configCache.clear()
}

/** 输入：配置路径列表；输出：稳定的缓存键。 */
function configCacheKey(paths: readonly string[]): string {
  return JSON.stringify(paths)
}

/**
 * 输入：配置路径列表。
 * 输出：合并后的配置与缓存好的归一化设置。
 * 预期：1 秒内重复读取复用上一次结果，避免每个模型请求重复读盘与归一化。
 */
async function readMergedConfigCached(paths: readonly string[]): Promise<CachedConfigEntry> {
  const key = configCacheKey(paths)
  const cached = configCache.get(key)
  const elapsed = cached !== undefined ? Date.now() - cached.at : -1
  if (cached !== undefined && elapsed >= 0 && elapsed < CONFIG_CACHE_MS) return cached
  const result = await readMergedConfig(paths)
  const settings = normalizeSettings(result.values)
  const serverSettings = parseServerSettings(settings) ?? DEFAULT_SERVER_SETTINGS
  const entry: CachedConfigEntry = { at: Date.now(), result, settings, serverSettings }
  setBounded(configCache, key, entry, MAX_CONFIG_CACHE_ENTRIES)
  return entry
}

/**
 * 服务端需要的设置：全局字段 + 按模型覆盖。
 * 必须带上 `models`，否则按模型设置只在面板生效、压缩时退回全局值。
 */
export type ServerSettings = CompressionSettings & { readonly models: Record<string, ModelOverride> }

/** 读取/写入插件配置需要的上下文；只用到项目目录。 */
export interface SettingsContext {
  readonly location?: { readonly directory?: string }
}
/** 插件最近一次从模型解析到的原生窗口；TUI 用它把绝对值换算成百分比。 */
export const RESOLVED_WINDOW_KEY = "window:last"

/** 最近一次解析到的「生效窗口」＝ min(settings.contextLimit, 原生窗口)；自动压缩用它折算阈值。 */
export const EFFECTIVE_WINDOW_KEY = "window:effective"

/** 输入：会话 ID；输出：该会话最近一次解析到的原生窗口 key。 */
export function resolvedWindowKey(sessionID: string): string {
  return `window:last:${sessionID}`
}

/** 输入：会话 ID；输出：该会话生效窗口 key。多会话并行时不能共用全局值。 */
export function effectiveWindowKey(sessionID: string): string {
  return `window:effective:${sessionID}`
}

/** 输入：会话 ID；输出：写下该窗口时用的模型 key，用于换模型后识别陈旧缓存。 */
export function effectiveWindowModelKey(sessionID: string): string {
  return `window:effective-model:${sessionID}`
}

/** 输入：模型标识；输出：该模型原生窗口在 storage 里的 key。 */
export function windowKey(providerID: string, modelID: string): string {
  return `window:${providerID}/${modelID}`
}

/**
 * 输入：插件上下文 + 可选的会话 ID。
 * 输出：缓存里的原生窗口 token 数；都没有时 undefined。
 * 预期：有会话时先按会话模型、再按该会话解析值；最后回退全局最近解析值。
 *       每一级只接受正数。
 */
export async function readStoredWindow(
  ctx: Plugin.Context,
  sessionID?: string,
): Promise<number | undefined> {
  const read = async (key: string): Promise<number | undefined> => {
    const value = await ctx.storage.get(key).catch(() => undefined)
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
  }
  if (sessionID !== undefined) {
    const model = await ctx.session
      .get({ sessionID })
      .then((session) => session.model)
      .catch(() => undefined)
    if (model !== undefined) {
      const stored = await read(windowKey(model.providerID, model.id))
      if (stored !== undefined) return stored
    }
    const scoped = await read(resolvedWindowKey(sessionID))
    if (scoped !== undefined) return scoped
  }
  return read(RESOLVED_WINDOW_KEY)
}

export const DEFAULT_SERVER_SETTINGS: ServerSettings = {
  ...settingsDefaults(SERVER_SETTINGS_SPEC),
  models: {},
}

/**
 * 输入：storage 里的原始值。
 * 输出：合法设置；非法返回 undefined。
 * 预期：逐字段走声明表的严格解析（原始范围优先、不做宽容取整，`200000.4` 仍算越界），
 *       范围外的值一律拒绝，不静默修正；`triggerPercent` 缺失即整份拒绝；
 *       不在服务端声明表里的键（如旧的全局 `contextLimit`）被忽略，不参与解析；
 *       按模型覆盖用同一套宽容归一化，非法条目丢弃。
 */
export function parseServerSettings(value: unknown): ServerSettings | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const record = value as Record<string, unknown>
  const parsed = parseStrictRecord(SERVER_SETTINGS_SPEC, record, ["triggerPercent"])
  if (parsed === undefined) return undefined
  // 按模型覆盖必须一起带过来，否则服务端永远只看到全局值，TUI 面板上的按模型设置形同虚设。
  return { ...parsed, models: normalizeModelOverrides(record["models"]) }
}

/**
 * 输入：插件上下文 + 可选 TUI 传来的层路径。
 * 输出：合并后的完整设置。
 * 预期：默认值 < 全局 < 远项目 < 近项目；坏层跳过，字段缺失按默认值补齐。
 *       结果按路径缓存 1 秒，避免每个模型请求重复读盘；保存后立即失效。
 */
export async function loadSettings(ctx: SettingsContext, layers?: readonly string[]): Promise<Settings> {
  const paths = resolveConfigFiles(ctx.location?.directory ?? process.cwd(), layers)
  return (await readMergedConfigCached(paths)).settings
}

/** 输入：插件上下文 + 可选层路径；输出：服务端压缩设置（非法值回退默认）。 */
export async function loadServerSettings(
  ctx: SettingsContext,
  layers?: readonly string[],
): Promise<ServerSettings> {
  const paths = resolveConfigFiles(ctx.location?.directory ?? process.cwd(), layers)
  return (await readMergedConfigCached(paths)).serverSettings
}

/**
 * 输入：插件上下文 + 完整设置 + 可选层路径。
 * 输出：实际写入的目标配置文件绝对路径；失败抛错，由 RPC 转成 ok:false。
 * 预期：只把变化键写进最近的已存在项目文件；没有项目文件时写全局。
 */
export async function saveSettings(
  ctx: SettingsContext,
  settings: Settings,
  layers?: readonly string[],
): Promise<string> {
  const paths = resolveConfigFiles(ctx.location?.directory ?? process.cwd(), layers)
  const merged = await readMergedConfig(paths)
  const normalized = normalizeSettings({ ...settings })
  // 按模型设置只落「与全局默认不同」的字段；整条都等于继承值时删掉这一条。
  const base = resolveForModel({ ...normalized, models: {} }, undefined)
  const pruned: Record<string, ModelOverride> = {}
  for (const [key, override] of Object.entries(normalized.models)) {
    const kept = pruneModelOverride(override, base)
    if (kept !== undefined) pruned[key] = kept
  }
  const next: Settings = { ...normalized, models: pruned }
  const patch = diffConfig(merged.values, { ...next })
  // 全空的 models 不写：空对象也会被当成一次变化，最后又把键删掉。
  if (patch !== undefined && Object.keys(pruned).length === 0) delete patch["models"]
  const target = await nearestExistingConfig(paths)
  if (target === undefined) throw new Error("no plugin config path")
  let wrote = false
  try {
    if (patch !== undefined) {
      const result = await writeConfigValues(target, patch)
      if (!result.ok) throw new Error(result.error)
      wrote = true
    }
    const currentModels = merged.values["models"]
    const explicitlyRemoved =
      Object.keys(normalized.models).length === 0 && currentModels !== undefined
        ? [["models"]]
        : diffRemovedPaths({ models: currentModels ?? {} }, { models: normalized.models })
    const prunedRemoved =
      Object.keys(pruned).length === 0 && currentModels !== undefined
        ? [["models"]]
        : diffRemovedPaths({ models: currentModels ?? {} }, { models: pruned })
    if (explicitlyRemoved.length > 0) {
      for (const layerPath of paths) {
        const result = await removeConfigValues(layerPath, explicitlyRemoved)
        if (!result.ok) throw new Error(result.error)
        wrote = true
      }
    }
    const implicitOnly = prunedRemoved.filter(
      (path) => !explicitlyRemoved.some((ex) => ex.length === path.length && ex.every((seg, i) => seg === path[i])),
    )
    if (implicitOnly.length > 0) {
      const result = await removeConfigValues(target, implicitOnly)
      if (!result.ok) throw new Error(result.error)
      wrote = true
    }
  } finally {
    // 写盘后立刻失效（即便后续层清理抛错），避免随后的 settingsGet 读到旧缓存。
    if (wrote) clearConfigCache()
  }
  return target
}
