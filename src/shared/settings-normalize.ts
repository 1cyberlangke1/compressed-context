/**
 * TUI 面板设置：旧数据迁移与合法化。
 *
 * 输入：storage 里任意形状的旧设置对象（可能缺字段、类型不对）。
 * 输出：补齐后的合法 `Settings` / 单条 `ModelOverride`。
 * 预期：绝不抛错；配置写入只保留与继承值不同的字段，最终可从文件复原。
 */

import { readInt } from "./parse.ts"
import {
  DEFAULT_AUTO_COMPRESS,
  DEFAULT_CACHE_CHART_EXPANDED,
  DEFAULT_CACHE_DROPS_ENABLED,
  DEFAULT_CACHE_DROPS_EXPANDED,
  DEFAULT_CACHE_DROPS_IGNORE_APPEND,
  DEFAULT_CACHE_DROPS_MAX_RECORDS,
  DEFAULT_CACHE_DROPS_THRESHOLD,
  DEFAULT_CACHE_EXPANDED,
  DEFAULT_CACHE_LOG_EXPANDED,
  DEFAULT_DECOMPRESS_INLINE_MAX,
  DEFAULT_DECOMPRESS_SHOW_TOKENS,
  DEFAULT_DECOMPRESS_TEMP_CAP,
  DEFAULT_DECOMPRESS_TEMP_MAX_AGE_HOURS,
  DEFAULT_ENABLE_CHECKPOINT_TREE_TOOL,
  DEFAULT_ENABLE_COMPRESS_TOOL,
  DEFAULT_ENABLE_DECOMPRESS_TOOL,
  DEFAULT_NUDGE_GROWTH_TOKENS,
  DEFAULT_RECENT_T1_BLOCKS,
  DEFAULT_SHOW_BLOCK_TOKENS,
  DEFAULT_SHOW_CACHE_CHART,
  DEFAULT_SHOW_CACHE_DROPS,
  DEFAULT_SHOW_CACHE_LOG,
  DEFAULT_SHOW_SUMMARIES,
  DEFAULT_SHOW_TIMELINE,
  DEFAULT_SUMMARIES_EXPANDED,
  DEFAULT_SUMMARY_BLOCK_PERCENT,
  DEFAULT_SUMMARY_TOTAL_PERCENT,
  DEFAULT_NATIVE_COMPACTION_PROMPT_DISMISSED,
  DEFAULT_SETTINGS,
  MAX_CACHE_DROPS_MAX_RECORDS,
  MAX_CACHE_DROPS_THRESHOLD,
  MAX_DECOMPRESS_INLINE_MAX,
  MAX_DECOMPRESS_TEMP_CAP,
  MAX_DECOMPRESS_TEMP_MAX_AGE_HOURS,
  MAX_TRIGGER_PERCENT,
  MIN_CACHE_DROPS_MAX_RECORDS,
  MIN_CACHE_DROPS_THRESHOLD,
  MIN_DECOMPRESS_INLINE_MAX,
  MIN_DECOMPRESS_TEMP_CAP,
  MIN_DECOMPRESS_TEMP_MAX_AGE_HOURS,
  MIN_TRIGGER_PERCENT,
} from "./settings-defaults.ts"
import {
  isLocaleSetting,
  isSummaryLanguage,
  readNudgeGrowthTokens,
  readOptionalLimit,
  readOptionalNudge,
  readOptionalPercent,
  readOptionalRecentT1Blocks,
  readRecentT1Blocks,
  readSummaryPercent,
} from "./settings-parse.ts"
import type { ModelOverride, Settings } from "./settings-types.ts"
import { DEFAULT_SUMMARY_FORMAT, isSummaryFormat } from "./settings-types.ts"

/**
 * 输入：任意值；输出：单条模型覆盖。
 * 预期：只保留合法字段；一个合法字段都没有时返回 undefined，避免配置里留空对象。
 */
export function normalizeModelOverride(value: unknown): ModelOverride | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const override: ModelOverride = {}
  const limit = readOptionalLimit(record["contextLimit"])
  if (limit !== undefined) override.contextLimit = limit
  const trigger = record["triggerPercent"]
  if (typeof trigger === "number" && Number.isFinite(trigger)) {
    const rounded = Math.round(trigger)
    if (rounded >= MIN_TRIGGER_PERCENT && rounded <= MAX_TRIGGER_PERCENT) override.triggerPercent = rounded
  }
  const nudge = readOptionalNudge(record["nudgeGrowthTokens"])
  if (nudge !== undefined) override.nudgeGrowthTokens = nudge
  const block = readOptionalPercent(record["summaryBlockPercent"])
  if (block !== undefined) override.summaryBlockPercent = block
  const total = readOptionalPercent(record["summaryTotalPercent"])
  if (total !== undefined) override.summaryTotalPercent = total
  const recent = readOptionalRecentT1Blocks(record["recentT1Blocks"])
  if (recent !== undefined) override.recentT1Blocks = recent
  return Object.keys(override).length === 0 ? undefined : override
}

/**
 * 输入：配置里的 `models` 值；输出：键 → 覆盖的映射。
 * 预期：空键、含空白的键、非法条目、没有合法字段的条目全部丢弃；绝不抛错。
 */
export function normalizeModelOverrides(value: unknown): Record<string, ModelOverride> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {}
  const result: Record<string, ModelOverride> = {}
  for (const [rawKey, rawValue] of Object.entries(value as Record<string, unknown>)) {
    const key = rawKey.trim()
    if (key.length === 0 || /\s/.test(key)) continue
    const override = normalizeModelOverride(rawValue)
    if (override !== undefined) result[key] = override
  }
  return result
}

/**
 * 输入：任意设置对象（可能来自旧版本、缺字段或类型不对）。
 * 输出：补齐后的合法设置。
 * 预期：用于启动时迁移 storage 里的旧数据，绝不抛错；旧的绝对值字段不再读取，统一回到百分比默认。
 */
export function normalizeSettings(value: Readonly<Record<string, unknown>>): Settings {
  const percent = value["triggerPercent"]
  const blockPercent = readSummaryPercent(value["summaryBlockPercent"], DEFAULT_SUMMARY_BLOCK_PERCENT)
  const totalPercent = readSummaryPercent(value["summaryTotalPercent"], DEFAULT_SUMMARY_TOTAL_PERCENT)
  return {
    enabled: typeof value["enabled"] === "boolean" ? value["enabled"] : DEFAULT_SETTINGS.enabled,
    models: normalizeModelOverrides(value["models"]),
    expanded: typeof value["expanded"] === "boolean" ? value["expanded"] : DEFAULT_SETTINGS.expanded,
    locale: isLocaleSetting(value["locale"]) ? value["locale"] : DEFAULT_SETTINGS.locale,
    triggerPercent:
      typeof percent === "number" && Number.isFinite(percent) && percent >= MIN_TRIGGER_PERCENT && percent <= MAX_TRIGGER_PERCENT
        ? Math.round(percent)
        : DEFAULT_SETTINGS.triggerPercent,
    nudgeGrowthTokens: readNudgeGrowthTokens(value["nudgeGrowthTokens"], DEFAULT_NUDGE_GROWTH_TOKENS),
    summaryBlockPercent: blockPercent,
    summaryTotalPercent: totalPercent,
    recentT1Blocks: readRecentT1Blocks(value["recentT1Blocks"], DEFAULT_RECENT_T1_BLOCKS),
    summaryLanguage: isSummaryLanguage(value["summaryLanguage"]) ? value["summaryLanguage"] : "auto",
    summaryFormat: isSummaryFormat(value["summaryFormat"]) ? value["summaryFormat"] : DEFAULT_SUMMARY_FORMAT,
    autoCompress: typeof value["autoCompress"] === "boolean" ? value["autoCompress"] : DEFAULT_AUTO_COMPRESS,
    enableCompressTool:
      typeof value["enableCompressTool"] === "boolean" ? value["enableCompressTool"] : DEFAULT_ENABLE_COMPRESS_TOOL,
    enableDecompressTool:
      typeof value["enableDecompressTool"] === "boolean" ? value["enableDecompressTool"] : DEFAULT_ENABLE_DECOMPRESS_TOOL,
    enableCheckpointTreeTool:
      typeof value["enableCheckpointTreeTool"] === "boolean"
        ? value["enableCheckpointTreeTool"]
        : DEFAULT_ENABLE_CHECKPOINT_TREE_TOOL,
    showTimeline: typeof value["showTimeline"] === "boolean" ? value["showTimeline"] : DEFAULT_SHOW_TIMELINE,
    showBlockTokens: typeof value["showBlockTokens"] === "boolean" ? value["showBlockTokens"] : DEFAULT_SHOW_BLOCK_TOKENS,
    cacheExpanded: typeof value["cacheExpanded"] === "boolean" ? value["cacheExpanded"] : DEFAULT_CACHE_EXPANDED,
    showCacheChart: typeof value["showCacheChart"] === "boolean" ? value["showCacheChart"] : DEFAULT_SHOW_CACHE_CHART,
    cacheChartExpanded:
      typeof value["cacheChartExpanded"] === "boolean" ? value["cacheChartExpanded"] : DEFAULT_CACHE_CHART_EXPANDED,
    showCacheLog: typeof value["showCacheLog"] === "boolean" ? value["showCacheLog"] : DEFAULT_SHOW_CACHE_LOG,
    cacheLogExpanded:
      typeof value["cacheLogExpanded"] === "boolean" ? value["cacheLogExpanded"] : DEFAULT_CACHE_LOG_EXPANDED,
    showSummaries: typeof value["showSummaries"] === "boolean" ? value["showSummaries"] : DEFAULT_SHOW_SUMMARIES,
    summariesExpanded:
      typeof value["summariesExpanded"] === "boolean" ? value["summariesExpanded"] : DEFAULT_SUMMARIES_EXPANDED,
    nativeCompactionPromptDismissed:
      typeof value["nativeCompactionPromptDismissed"] === "boolean"
        ? value["nativeCompactionPromptDismissed"]
        : DEFAULT_NATIVE_COMPACTION_PROMPT_DISMISSED,
    decompressInlineMax: readInt(
      value["decompressInlineMax"],
      MIN_DECOMPRESS_INLINE_MAX,
      MAX_DECOMPRESS_INLINE_MAX,
      DEFAULT_DECOMPRESS_INLINE_MAX,
    ),
    decompressTempCap: readInt(
      value["decompressTempCap"],
      MIN_DECOMPRESS_TEMP_CAP,
      MAX_DECOMPRESS_TEMP_CAP,
      DEFAULT_DECOMPRESS_TEMP_CAP,
    ),
    decompressTempMaxAgeHours: readInt(
      value["decompressTempMaxAgeHours"],
      MIN_DECOMPRESS_TEMP_MAX_AGE_HOURS,
      MAX_DECOMPRESS_TEMP_MAX_AGE_HOURS,
      DEFAULT_DECOMPRESS_TEMP_MAX_AGE_HOURS,
    ),
    decompressShowTokens:
      typeof value["decompressShowTokens"] === "boolean" ? value["decompressShowTokens"] : DEFAULT_DECOMPRESS_SHOW_TOKENS,
    cacheDropsEnabled:
      typeof value["cacheDropsEnabled"] === "boolean" ? value["cacheDropsEnabled"] : DEFAULT_CACHE_DROPS_ENABLED,
    cacheDropsThreshold: readInt(
      value["cacheDropsThreshold"],
      MIN_CACHE_DROPS_THRESHOLD,
      MAX_CACHE_DROPS_THRESHOLD,
      DEFAULT_CACHE_DROPS_THRESHOLD,
    ),
    cacheDropsMaxRecords: readInt(
      value["cacheDropsMaxRecords"],
      MIN_CACHE_DROPS_MAX_RECORDS,
      MAX_CACHE_DROPS_MAX_RECORDS,
      DEFAULT_CACHE_DROPS_MAX_RECORDS,
    ),
    cacheDropsIgnoreAppend:
      typeof value["cacheDropsIgnoreAppend"] === "boolean"
        ? value["cacheDropsIgnoreAppend"]
        : DEFAULT_CACHE_DROPS_IGNORE_APPEND,
    cacheDropsExpanded:
      typeof value["cacheDropsExpanded"] === "boolean" ? value["cacheDropsExpanded"] : DEFAULT_CACHE_DROPS_EXPANDED,
    showCacheDrops: typeof value["showCacheDrops"] === "boolean" ? value["showCacheDrops"] : DEFAULT_SHOW_CACHE_DROPS,
  }
}

/**
 * 输入：插件 options 的原始值（可能缺失或类型不对）。
 * 输出：合法的初始设置。
 * 预期：非法值回退默认值，绝不抛错。
 */
export function initialSettings(options: Readonly<Record<string, unknown>>): Settings {
  return normalizeSettings(options)
}
