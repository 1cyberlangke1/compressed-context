/**
 * TUI 面板设置：默认值与上下限常量（从 `schema-kit.ts` 声明派生）。
 *
 * 输入：`SETTINGS_SPEC` / `CONTEXT_LIMIT_SETTING` 声明。
 * 输出：各设置项的默认值、合法范围与 `DEFAULT_SETTINGS` 整表。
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
export const DEFAULT_SUMMARY_BLOCK_PERCENT = SETTINGS_SPEC.summaryBlockPercent.defaultValue
export const DEFAULT_SUMMARY_TOTAL_PERCENT = SETTINGS_SPEC.summaryTotalPercent.defaultValue

/**
 * 上下文窗口里预留给 system/tools/recent 的 token 数。
 * 摘要上限按 1 字符 ≈ 1 token 的最坏情况折算，保证 CJK 摘要也不会撑爆窗口。
 */
export const SUMMARY_WINDOW_RESERVE = 10_000

export const MIN_TRIGGER_PERCENT = SETTINGS_SPEC.triggerPercent.min
export const MAX_TRIGGER_PERCENT = SETTINGS_SPEC.triggerPercent.max
export const DEFAULT_TRIGGER_PERCENT = SETTINGS_SPEC.triggerPercent.defaultValue

/** 主动压缩提醒的默认增长量；0 表示关闭。 */
export const DEFAULT_NUDGE_GROWTH_TOKENS = SETTINGS_SPEC.nudgeGrowthTokens.defaultValue
export const MIN_NUDGE_GROWTH_TOKENS = SETTINGS_SPEC.nudgeGrowthTokens.min
export const MAX_NUDGE_GROWTH_TOKENS = SETTINGS_SPEC.nudgeGrowthTokens.max

/**
 * 合并时保留最新的这么多个 T1 块不参与合并（保留区）。
 * 0 表示关闭保留区；预算压力下会临时下调，见 distill.ts 的保留区让位逻辑。
 */
export const DEFAULT_RECENT_T1_BLOCKS = SETTINGS_SPEC.recentT1Blocks.defaultValue

/** 可用窗口下限：低于它连最小摘要都放不下。 */
export const MIN_CONTEXT_LIMIT = CONTEXT_LIMIT_SETTING.min
export const MAX_CONTEXT_LIMIT = CONTEXT_LIMIT_SETTING.max

/** 自动压缩总开关：关掉后只保留手动 /compact 和 compress 工具。 */
export const DEFAULT_AUTO_COMPRESS = SETTINGS_SPEC.autoCompress.defaultValue

/** 工具开关：关掉后工具仍注册，但调用会返回明确错误。 */
export const DEFAULT_ENABLE_COMPRESS_TOOL = SETTINGS_SPEC.enableCompressTool.defaultValue
export const DEFAULT_ENABLE_DECOMPRESS_TOOL = SETTINGS_SPEC.enableDecompressTool.defaultValue

/** checkpoint_tree（对话树）工具开关。 */
export const DEFAULT_ENABLE_CHECKPOINT_TREE_TOOL = SETTINGS_SPEC.enableCheckpointTreeTool.defaultValue

/** 块头是否显示时间线 / 估算 token；默认关闭，避免多占 token。 */
export const DEFAULT_SHOW_TIMELINE = SETTINGS_SPEC.showTimeline.defaultValue
export const DEFAULT_SHOW_BLOCK_TOKENS = SETTINGS_SPEC.showBlockTokens.defaultValue

/** 面板显示项；都是 TUI 本地状态，不发给服务端。 */
export const DEFAULT_CACHE_EXPANDED = SETTINGS_SPEC.cacheExpanded.defaultValue
export const DEFAULT_SHOW_CACHE_CHART = SETTINGS_SPEC.showCacheChart.defaultValue
export const DEFAULT_CACHE_CHART_EXPANDED = SETTINGS_SPEC.cacheChartExpanded.defaultValue
export const DEFAULT_SHOW_CACHE_LOG = SETTINGS_SPEC.showCacheLog.defaultValue
export const DEFAULT_CACHE_LOG_EXPANDED = SETTINGS_SPEC.cacheLogExpanded.defaultValue
export const DEFAULT_SHOW_SUMMARIES = SETTINGS_SPEC.showSummaries.defaultValue
export const DEFAULT_SUMMARIES_EXPANDED = SETTINGS_SPEC.summariesExpanded.defaultValue
export const DEFAULT_NATIVE_COMPACTION_PROMPT_DISMISSED = SETTINGS_SPEC.nativeCompactionPromptDismissed.defaultValue

/** decompress 返回分级与临时文件上限。 */
export const DEFAULT_DECOMPRESS_INLINE_MAX = SETTINGS_SPEC.decompressInlineMax.defaultValue
export const DEFAULT_DECOMPRESS_TEMP_CAP = SETTINGS_SPEC.decompressTempCap.defaultValue
export const DEFAULT_DECOMPRESS_TEMP_MAX_AGE_HOURS = SETTINGS_SPEC.decompressTempMaxAgeHours.defaultValue
export const DEFAULT_DECOMPRESS_SHOW_TOKENS = SETTINGS_SPEC.decompressShowTokens.defaultValue
export const MIN_DECOMPRESS_INLINE_MAX = SETTINGS_SPEC.decompressInlineMax.min
export const MAX_DECOMPRESS_INLINE_MAX = SETTINGS_SPEC.decompressInlineMax.max
export const MIN_DECOMPRESS_TEMP_CAP = SETTINGS_SPEC.decompressTempCap.min
export const MAX_DECOMPRESS_TEMP_CAP = SETTINGS_SPEC.decompressTempCap.max
export const MIN_DECOMPRESS_TEMP_MAX_AGE_HOURS = SETTINGS_SPEC.decompressTempMaxAgeHours.min
export const MAX_DECOMPRESS_TEMP_MAX_AGE_HOURS = SETTINGS_SPEC.decompressTempMaxAgeHours.max

/** 缓存突变记录：命中率跌幅阈值（百分点）与每个会话的记录条数上限。 */
export const DEFAULT_CACHE_DROPS_THRESHOLD = SETTINGS_SPEC.cacheDropsThreshold.defaultValue
export const MIN_CACHE_DROPS_THRESHOLD = SETTINGS_SPEC.cacheDropsThreshold.min
export const MAX_CACHE_DROPS_THRESHOLD = SETTINGS_SPEC.cacheDropsThreshold.max
export const DEFAULT_CACHE_DROPS_MAX_RECORDS = SETTINGS_SPEC.cacheDropsMaxRecords.defaultValue
export const MIN_CACHE_DROPS_MAX_RECORDS = SETTINGS_SPEC.cacheDropsMaxRecords.min
export const MAX_CACHE_DROPS_MAX_RECORDS = SETTINGS_SPEC.cacheDropsMaxRecords.max
/** 缓存突变侧栏分区是否展开；纯 TUI 状态。 */
export const DEFAULT_CACHE_DROPS_EXPANDED = SETTINGS_SPEC.cacheDropsExpanded.defaultValue
/** 缓存突变侧栏分区是否显示；纯 TUI 状态。 */
export const DEFAULT_SHOW_CACHE_DROPS = SETTINGS_SPEC.showCacheDrops.defaultValue
/** 缓存突变记录总开关；关闭时不抓请求体、不算差异、不写记录。 */
export const DEFAULT_CACHE_DROPS_ENABLED = SETTINGS_SPEC.cacheDropsEnabled.defaultValue
/** 是否忽略「仅追加」造成的突变；默认关闭，默认仍完整记录。 */
export const DEFAULT_CACHE_DROPS_IGNORE_APPEND = SETTINGS_SPEC.cacheDropsIgnoreAppend.defaultValue

/** 计费守护开关与摆放（默认开启、自动摆放）。 */
export const DEFAULT_BILLING_GUARD_ENABLED = SETTINGS_SPEC.billingGuardEnabled.defaultValue
export const DEFAULT_BILLING_GUARD_PLACEMENT = SETTINGS_SPEC.billingGuardPlacement.defaultValue

/** 全表默认值：声明派生 + 空的按模型覆盖容器。 */
export const DEFAULT_SETTINGS: Settings = { ...settingsDefaults(SETTINGS_SPEC), models: {} }
