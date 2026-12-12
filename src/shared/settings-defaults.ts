/**
 * TUI 面板设置：默认值与上下限常量。
 *
 * 输入：无（纯常量）。
 * 输出：各设置项的默认值、合法范围与 `DEFAULT_SETTINGS` 整表。
 * 预期：所有回退值集中在此定义，归一化 / 解析模块只引用不重定义。
 */

import type { Settings } from "./settings-types.ts"
import { DEFAULT_SUMMARY_FORMAT } from "./settings-types.ts"

/** 单条摘要的最小字符数；只用于把绝对值输入换算成百分比时的下界。 */
export const MIN_SUMMARY_BLOCK_CHARS = 500

/** 窗口未知时（还没拿到模型信息）退回的绝对值上限。 */
export const DEFAULT_SUMMARY_BLOCK_CHARS = 20_000
export const DEFAULT_SUMMARY_TOTAL_CHARS = 100_000

/** 摘要上限允许的窗口百分比范围。 */
export const MIN_SUMMARY_PERCENT = 1
export const MAX_SUMMARY_PERCENT = 90
export const DEFAULT_SUMMARY_BLOCK_PERCENT = 10
export const DEFAULT_SUMMARY_TOTAL_PERCENT = 50

/**
 * 上下文窗口里预留给 system/tools/recent 的 token 数。
 * 摘要上限按 1 字符 ≈ 1 token 的最坏情况折算，保证 CJK 摘要也不会撑爆窗口。
 */
export const SUMMARY_WINDOW_RESERVE = 10_000



export const MIN_TRIGGER_PERCENT = 60
export const MAX_TRIGGER_PERCENT = 95
export const DEFAULT_TRIGGER_PERCENT = 80

/** 主动压缩提醒的默认增长量；0 表示关闭。 */
export const DEFAULT_NUDGE_GROWTH_TOKENS = 50_000
export const MIN_NUDGE_GROWTH_TOKENS = 1_000
export const MAX_NUDGE_GROWTH_TOKENS = 200_000

/**
 * 合并时保留最新的这么多个 T1 块不参与合并（保留区）。
 * 0 表示关闭保留区；预算压力下会临时下调，见 distill.ts 的保留区让位逻辑。
 */
export const DEFAULT_RECENT_T1_BLOCKS = 2

/** 可用窗口下限：低于它连最小摘要都放不下。 */
export const MIN_CONTEXT_LIMIT = 50_000
export const MAX_CONTEXT_LIMIT = 10_000_000

/** 自动压缩总开关：关掉后只保留手动 /compact 和 compress 工具。 */
export const DEFAULT_AUTO_COMPRESS = true

/** 工具开关：关掉后工具仍注册，但调用会返回明确错误。 */
export const DEFAULT_ENABLE_COMPRESS_TOOL = true
export const DEFAULT_ENABLE_DECOMPRESS_TOOL = true

/** checkpoint_tree（对话树）工具开关。 */
export const DEFAULT_ENABLE_CHECKPOINT_TREE_TOOL = true

/** 块头是否显示时间线 / 估算 token；默认关闭，避免多占 token。 */
export const DEFAULT_SHOW_TIMELINE = false
export const DEFAULT_SHOW_BLOCK_TOKENS = false

/** 面板显示项；都是 TUI 本地状态，不发给服务端。 */
export const DEFAULT_CACHE_EXPANDED = true
export const DEFAULT_SHOW_CACHE_CHART = true
export const DEFAULT_CACHE_CHART_EXPANDED = true
export const DEFAULT_SHOW_CACHE_LOG = false
export const DEFAULT_CACHE_LOG_EXPANDED = false
export const DEFAULT_SHOW_SUMMARIES = true
export const DEFAULT_SUMMARIES_EXPANDED = true
export const DEFAULT_NATIVE_COMPACTION_PROMPT_DISMISSED = false

/** decompress 返回分级与临时文件上限。 */
export const DEFAULT_DECOMPRESS_INLINE_MAX = 10_000
export const DEFAULT_DECOMPRESS_TEMP_CAP = 50
export const DEFAULT_DECOMPRESS_TEMP_MAX_AGE_HOURS = 24
export const DEFAULT_DECOMPRESS_SHOW_TOKENS = true
export const MIN_DECOMPRESS_INLINE_MAX = 1_000
export const MAX_DECOMPRESS_INLINE_MAX = 1_000_000
export const MIN_DECOMPRESS_TEMP_CAP = 1
export const MAX_DECOMPRESS_TEMP_CAP = 1_000
export const MIN_DECOMPRESS_TEMP_MAX_AGE_HOURS = 1
export const MAX_DECOMPRESS_TEMP_MAX_AGE_HOURS = 720

/** 缓存突变记录：命中率跌幅阈值（百分点）与每个会话的记录条数上限。 */
export const DEFAULT_CACHE_DROPS_THRESHOLD = 10
export const MIN_CACHE_DROPS_THRESHOLD = 1
export const MAX_CACHE_DROPS_THRESHOLD = 100
export const DEFAULT_CACHE_DROPS_MAX_RECORDS = 100
export const MIN_CACHE_DROPS_MAX_RECORDS = 1
export const MAX_CACHE_DROPS_MAX_RECORDS = 1000
/** 缓存突变侧栏分区是否展开；纯 TUI 状态。 */
export const DEFAULT_CACHE_DROPS_EXPANDED = true
/** 缓存突变侧栏分区是否显示；纯 TUI 状态。 */
export const DEFAULT_SHOW_CACHE_DROPS = true
/** 缓存突变记录总开关；关闭时不抓请求体、不算差异、不写记录。 */
export const DEFAULT_CACHE_DROPS_ENABLED = false
/** 是否忽略「仅追加」造成的突变；默认关闭，默认仍完整记录。 */
export const DEFAULT_CACHE_DROPS_IGNORE_APPEND = false

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  models: {},
  expanded: true,
  locale: "auto",
  triggerPercent: DEFAULT_TRIGGER_PERCENT,
  nudgeGrowthTokens: DEFAULT_NUDGE_GROWTH_TOKENS,
  summaryBlockPercent: DEFAULT_SUMMARY_BLOCK_PERCENT,
  summaryTotalPercent: DEFAULT_SUMMARY_TOTAL_PERCENT,
  recentT1Blocks: DEFAULT_RECENT_T1_BLOCKS,
  summaryLanguage: "auto",
  summaryFormat: DEFAULT_SUMMARY_FORMAT,
  autoCompress: DEFAULT_AUTO_COMPRESS,
  enableCompressTool: DEFAULT_ENABLE_COMPRESS_TOOL,
  enableDecompressTool: DEFAULT_ENABLE_DECOMPRESS_TOOL,
  enableCheckpointTreeTool: DEFAULT_ENABLE_CHECKPOINT_TREE_TOOL,
  showTimeline: DEFAULT_SHOW_TIMELINE,
  showBlockTokens: DEFAULT_SHOW_BLOCK_TOKENS,
  cacheExpanded: DEFAULT_CACHE_EXPANDED,
  showCacheChart: DEFAULT_SHOW_CACHE_CHART,
  cacheChartExpanded: DEFAULT_CACHE_CHART_EXPANDED,
  showCacheLog: DEFAULT_SHOW_CACHE_LOG,
  cacheLogExpanded: DEFAULT_CACHE_LOG_EXPANDED,
  showSummaries: DEFAULT_SHOW_SUMMARIES,
  summariesExpanded: DEFAULT_SUMMARIES_EXPANDED,
  nativeCompactionPromptDismissed: DEFAULT_NATIVE_COMPACTION_PROMPT_DISMISSED,
  decompressInlineMax: DEFAULT_DECOMPRESS_INLINE_MAX,
  decompressTempCap: DEFAULT_DECOMPRESS_TEMP_CAP,
  decompressTempMaxAgeHours: DEFAULT_DECOMPRESS_TEMP_MAX_AGE_HOURS,
  decompressShowTokens: DEFAULT_DECOMPRESS_SHOW_TOKENS,
  cacheDropsEnabled: DEFAULT_CACHE_DROPS_ENABLED,
  cacheDropsThreshold: DEFAULT_CACHE_DROPS_THRESHOLD,
  cacheDropsMaxRecords: DEFAULT_CACHE_DROPS_MAX_RECORDS,
  cacheDropsIgnoreAppend: DEFAULT_CACHE_DROPS_IGNORE_APPEND,
  cacheDropsExpanded: DEFAULT_CACHE_DROPS_EXPANDED,
  showCacheDrops: DEFAULT_SHOW_CACHE_DROPS,
}
