/**
 * TUI 面板设置：默认值与上下限常量（从 `schema-kit.ts` 声明派生）。
 *
 * 输入：`SETTINGS_SPEC` / `CONTEXT_LIMIT_SETTING` 声明。
 * 输出：各设置项的合法范围常量与 `DEFAULT_SETTINGS` 整表。
 * 预期：所有回退值与范围只在声明表里定义一份，本文件只做派生导出；
 *       与声明无关的窗口折算常量（预留 token、绝对值回退）仍在此集中定义。
 */

import { CONTEXT_LIMIT_SETTING, SETTINGS_SPEC, settingsDefaults } from "./schema-kit.ts"
import type { Settings } from "./settings-types.ts"

/** 单条摘要的最小字符数；只用于把绝对值输入换算成百分比时的下界。 */
export const MIN_SUMMARY_BLOCK_CHARS = 500

/** 窗口未知时（还没拿到模型信息）退回的绝对值上限。 */
export const DEFAULT_SUMMARY_BLOCK_CHARS = 20_000
export const DEFAULT_SUMMARY_TOTAL_CHARS = 100_000

/** 摘要上限允许的窗口百分比范围。 */
export const MIN_SUMMARY_PERCENT = SETTINGS_SPEC.summaryBlockPercent.min
export const MAX_SUMMARY_PERCENT = SETTINGS_SPEC.summaryBlockPercent.max

/**
 * 上下文窗口里预留给 system/tools/recent 的 token 数。
 * 摘要上限按 1 字符 ≈ 1 token 的最坏情况折算，保证 CJK 摘要也不会撑爆窗口。
 */
export const SUMMARY_WINDOW_RESERVE = 10_000

export const MIN_TRIGGER_PERCENT = SETTINGS_SPEC.triggerPercent.min
export const MAX_TRIGGER_PERCENT = SETTINGS_SPEC.triggerPercent.max
export const MAX_NUDGE_GROWTH_TOKENS = SETTINGS_SPEC.nudgeGrowthTokens.max

/** 可用窗口上下限：低于下限连最小摘要都放不下。 */
export const MIN_CONTEXT_LIMIT = CONTEXT_LIMIT_SETTING.min
export const MAX_CONTEXT_LIMIT = CONTEXT_LIMIT_SETTING.max


/** decompress 返回分级与临时文件上限范围。 */
export const MIN_DECOMPRESS_INLINE_MAX = SETTINGS_SPEC.decompressInlineMax.min
export const MAX_DECOMPRESS_INLINE_MAX = SETTINGS_SPEC.decompressInlineMax.max
export const MIN_DECOMPRESS_TEMP_CAP = SETTINGS_SPEC.decompressTempCap.min
export const MAX_DECOMPRESS_TEMP_CAP = SETTINGS_SPEC.decompressTempCap.max
export const MIN_DECOMPRESS_TEMP_MAX_AGE_HOURS = SETTINGS_SPEC.decompressTempMaxAgeHours.min
export const MAX_DECOMPRESS_TEMP_MAX_AGE_HOURS = SETTINGS_SPEC.decompressTempMaxAgeHours.max

/** 缓存突变记录：命中率跌幅阈值（百分点）与每个会话的记录条数范围。 */
export const MIN_CACHE_DROPS_THRESHOLD = SETTINGS_SPEC.cacheDropsThreshold.min
export const MAX_CACHE_DROPS_THRESHOLD = SETTINGS_SPEC.cacheDropsThreshold.max
export const MIN_CACHE_DROPS_MAX_RECORDS = SETTINGS_SPEC.cacheDropsMaxRecords.min
export const MAX_CACHE_DROPS_MAX_RECORDS = SETTINGS_SPEC.cacheDropsMaxRecords.max

/** 全表默认值：声明派生 + 空的按模型覆盖容器。 */
export const DEFAULT_SETTINGS: Settings = { ...settingsDefaults(SETTINGS_SPEC), models: {} }
