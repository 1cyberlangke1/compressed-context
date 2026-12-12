/**
 * TUI 面板设置：按模型生效值解析。
 *
 * 输入：全局设置 + 当前模型身份（`providerID/id` 精确匹配、仅 `id` 次之）。
 * 输出：该模型实际生效的 `ScopedSettings` 与折算后的摘要上限。
 * 预期：内置默认 < 全局字段 < `models[id]` < `models[providerID/id]`；
 *       窗口未知时退回默认绝对值，窗口上限按百分比扣预留后折算。
 */

import { readInt } from "./parse.ts"
import {
  DEFAULT_DECOMPRESS_INLINE_MAX,
  DEFAULT_DECOMPRESS_TEMP_CAP,
  DEFAULT_DECOMPRESS_TEMP_MAX_AGE_HOURS,
  DEFAULT_SUMMARY_BLOCK_CHARS,
  DEFAULT_SUMMARY_BLOCK_PERCENT,
  DEFAULT_SUMMARY_TOTAL_CHARS,
  DEFAULT_SUMMARY_TOTAL_PERCENT,
  MAX_DECOMPRESS_INLINE_MAX,
  MAX_DECOMPRESS_TEMP_CAP,
  MAX_DECOMPRESS_TEMP_MAX_AGE_HOURS,
  MIN_DECOMPRESS_INLINE_MAX,
  MIN_DECOMPRESS_TEMP_CAP,
  MIN_DECOMPRESS_TEMP_MAX_AGE_HOURS,
  SUMMARY_WINDOW_RESERVE,
} from "./settings-defaults.ts"
import { isSummaryLanguage, readSummaryPercent } from "./settings-parse.ts"
import type {
  CompressionSettings,
  LocaleSetting,
  ModelIdentity,
  ModelOverride,
  ScopedSettings,
  Settings,
  SummaryLanguage,
} from "./settings-types.ts"

/**
 * 输入：设置 + 当前模型（可为空）。
 * 输出：该模型实际使用的压缩设置；窗口一定存在（覆盖值或 "auto"）。
 * 预期：内置默认 < 全局字段 < `models[modelID]` < `models[providerID/modelID]`；
 *       全局没有 contextLimit，未覆盖时回落到 "auto"（模型原生窗口）。
 */
export function resolveForModel(
  settings: CompressionSettings & { readonly models?: Record<string, ModelOverride> },
  model: ModelIdentity | undefined,
): ScopedSettings {
  const { models, ...base } = settings
  const named = model === undefined ? undefined : models?.[model.id]
  const exact = model === undefined ? undefined : models?.[`${model.providerID}/${model.id}`]
  return {
    ...base,
    ...named,
    ...exact,
    contextLimit: exact?.contextLimit ?? named?.contextLimit ?? "auto",
  }
}

/**
 * 输入：一条覆盖 + 继承基线（合并后不含该条覆盖的设置）。
 * 输出：只保留与基线不同的字段；没有差异返回 undefined。
 * 预期：保存时只落真正的差异，全部等于继承值时整条删除，配置里不会留下冗余。
 *       基线必须带 contextLimit（未覆盖时是 "auto"），否则窗口差异判不出来。
 */
export function pruneModelOverride(
  override: ModelOverride,
  base: ScopedSettings,
): ModelOverride | undefined {
  const result: ModelOverride = {}
  if (override.contextLimit !== undefined && override.contextLimit !== base.contextLimit) {
    result.contextLimit = override.contextLimit
  }
  if (override.triggerPercent !== undefined && override.triggerPercent !== base.triggerPercent) {
    result.triggerPercent = override.triggerPercent
  }
  if (override.nudgeGrowthTokens !== undefined && override.nudgeGrowthTokens !== base.nudgeGrowthTokens) {
    result.nudgeGrowthTokens = override.nudgeGrowthTokens
  }
  if (override.summaryBlockPercent !== undefined && override.summaryBlockPercent !== base.summaryBlockPercent) {
    result.summaryBlockPercent = override.summaryBlockPercent
  }
  if (override.summaryTotalPercent !== undefined && override.summaryTotalPercent !== base.summaryTotalPercent) {
    result.summaryTotalPercent = override.summaryTotalPercent
  }
  if (override.recentT1Blocks !== undefined && override.recentT1Blocks !== base.recentT1Blocks) {
    result.recentT1Blocks = override.recentT1Blocks
  }
  return Object.keys(result).length === 0 ? undefined : result
}

/**
 * 输入：合并后的设置 + 生效窗口。
 * 输出：触发自动压缩的 token 数；窗口未知或非法时返回 undefined。
 * 预期：阈值永远按当前模型自己的窗口算，不缓存绝对值。
 */
export function triggerTokens(
  settings: CompressionSettings,
  window: number | undefined,
): number | undefined {
  if (window === undefined || !Number.isFinite(window) || window <= 0) return undefined
  return Math.round(window * (settings.triggerPercent / 100))
}

/** 输入：设置对象（可能是热重载前的旧对象，字段缺失）。输出：合法的单条摘要百分比。 */
export function effectiveSummaryBlockPercent(settings: Settings): number {
  return readSummaryPercent(settings.summaryBlockPercent, DEFAULT_SUMMARY_BLOCK_PERCENT)
}

/** 输入：设置对象。输出：合法的全部摘要百分比。 */
export function effectiveSummaryTotalPercent(settings: Settings): number {
  return readSummaryPercent(settings.summaryTotalPercent, DEFAULT_SUMMARY_TOTAL_PERCENT)
}

/** 输入：设置；输出：合法的摘要语言。 */
export function effectiveSummaryLanguage(settings: Settings): SummaryLanguage {
  return isSummaryLanguage(settings.summaryLanguage) ? settings.summaryLanguage : "auto"
}

/** 输入：设置；输出：合法的 decompress 内联上限。 */
export function effectiveDecompressInlineMax(settings: { readonly decompressInlineMax?: unknown }): number {
  return readInt(
    settings.decompressInlineMax,
    MIN_DECOMPRESS_INLINE_MAX,
    MAX_DECOMPRESS_INLINE_MAX,
    DEFAULT_DECOMPRESS_INLINE_MAX,
  )
}

/** 输入：设置；输出：合法的 decompress 临时文件上限。 */
export function effectiveDecompressTempCap(settings: { readonly decompressTempCap?: unknown }): number {
  return readInt(
    settings.decompressTempCap,
    MIN_DECOMPRESS_TEMP_CAP,
    MAX_DECOMPRESS_TEMP_CAP,
    DEFAULT_DECOMPRESS_TEMP_CAP,
  )
}

/** 输入：设置；输出：合法的临时文件保留小时数。 */
export function effectiveDecompressTempMaxAgeHours(settings: {
  readonly decompressTempMaxAgeHours?: unknown
}): number {
  return readInt(
    settings.decompressTempMaxAgeHours,
    MIN_DECOMPRESS_TEMP_MAX_AGE_HOURS,
    MAX_DECOMPRESS_TEMP_MAX_AGE_HOURS,
    DEFAULT_DECOMPRESS_TEMP_MAX_AGE_HOURS,
  )
}

/**
 * 输入：设置（结构同 Settings，允许缺字段）+ 已知窗口 token 数。
 * 输出：折算后的字符上限与合并预算。
 * 预期：窗口未知时退回默认绝对值；窗口已知时按百分比折算，并扣除 system/tools/recent 预留。
 */
export function resolveSummaryLimits(
  settings: {
    readonly summaryBlockPercent?: unknown
    readonly summaryTotalPercent?: unknown
  },
  windowTokens: number | undefined,
): { blockChars: number; totalChars: number; budgetTokens: number } {
  const blockPercent = effectiveSummaryBlockPercent(settings as Settings)
  const totalPercent = effectiveSummaryTotalPercent(settings as Settings)
  if (windowTokens === undefined || !Number.isFinite(windowTokens) || windowTokens <= 0) {
    return {
      blockChars: DEFAULT_SUMMARY_BLOCK_CHARS,
      totalChars: DEFAULT_SUMMARY_TOTAL_CHARS,
      budgetTokens: DEFAULT_SUMMARY_TOTAL_CHARS,
    }
  }
  const physical = Math.max(0, Math.floor(windowTokens) - SUMMARY_WINDOW_RESERVE)
  // 窗口百分比是 token 口径：预算按 token 算。
  // 提示词的字符上限沿用同一个数字——CJK 1 字≈1 token，英文 4 字符≈1 token，
  // 所以「字符数 = token 预算」永远是 token 预算的保守下界，模型写不出超预算的摘要。
  const blockTokens = Math.min(physical, Math.max(1, Math.round((windowTokens * blockPercent) / 100)))
  const totalTokens = Math.min(physical, Math.max(1, Math.round((windowTokens * totalPercent) / 100)))
  return { blockChars: blockTokens, totalChars: totalTokens, budgetTokens: totalTokens }
}

/**
 * 输入：语言设置。
 * 输出：传给 resolveMessages 的 locale。
 * 预期：auto 返回 undefined（交给系统检测），其余原样返回。
 */
export function localeArgument(locale: LocaleSetting): string | undefined {
  return locale === "auto" ? undefined : locale
}
