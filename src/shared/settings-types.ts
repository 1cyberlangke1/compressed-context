/**
 * TUI 面板设置：类型与枚举。
 *
 * 输入：无（纯类型声明）。
 * 输出：`CompressionSettings` / `Settings` / `ModelOverride` 等结构类型与取值枚举。
 * 预期：服务端压缩设置与 TUI 显示设置分层；枚举数组与判别函数同处一文件，
 *       保证 `as const` 元组与类型守卫不漂移。
 */

export const LOCALE_SETTINGS = ["auto", "zh", "en"] as const

export type LocaleSetting = (typeof LOCALE_SETTINGS)[number]

/** 摘要语言；auto 跟随源对话。 */
export const SUMMARY_LANGUAGES = ["auto", "zh", "en"] as const

export type SummaryLanguage = (typeof SUMMARY_LANGUAGES)[number]

/** 摘要格式：JSON 结构化、自由 Markdown，或模型间高密度 Babel。 */
export const SUMMARY_FORMATS = ["json", "markdown", "babel"] as const

export type SummaryFormat = (typeof SUMMARY_FORMATS)[number]

export const DEFAULT_SUMMARY_FORMAT: SummaryFormat = "markdown"

/** 输入：任意值；输出：是否是合法摘要格式。 */
export function isSummaryFormat(value: unknown): value is SummaryFormat {
  return typeof value === "string" && (SUMMARY_FORMATS as readonly string[]).includes(value)
}

/** 上下文窗口上限：auto 复用模型原生值，数字表示自定义 token 数。 */
export type ContextLimit = "auto" | number

/** 服务端关心的压缩设置；TUI 的 Settings 在此基础上加显示项。 */
export interface CompressionSettings {
  /** 强制压缩阈值（占用百分比） */
  triggerPercent: number
  /** 每增长多少 token 提醒模型可以主动压缩；0 关闭 */
  nudgeGrowthTokens: number
  /** 单条摘要最多占窗口的百分比 */
  summaryBlockPercent: number
  /** 全部摘要加起来最多占窗口的百分比 */
  summaryTotalPercent: number
  /** 保留区：最新的这么多个 T1 块不参与合并；0 关闭 */
  recentT1Blocks: number
  /** 摘要语言；只影响提示词 */
  summaryLanguage: SummaryLanguage
  /** 摘要格式：JSON 结构化 / Markdown 自然语言 / Babel 模型间高密度 */
  summaryFormat: SummaryFormat
  /** 自动压缩总开关 */
  autoCompress: boolean
  /** compress 工具开关 */
  enableCompressTool: boolean
  /** decompress 工具开关 */
  enableDecompressTool: boolean
  /** checkpoint_tree 工具开关（对话树） */
  enableCheckpointTreeTool: boolean
  /** 块头显示时间线 */
  showTimeline: boolean
  /** 块头显示估算 token */
  showBlockTokens: boolean
  /** decompress 内联上限（字符） */
  decompressInlineMax: number
  /** decompress 临时文件上限 */
  decompressTempCap: number
  /** 解压临时文件保留时长（小时）；启动时按 mtime 清理更老的文件 */
  decompressTempMaxAgeHours: number
  /** decompress 返回是否带估算 token */
  decompressShowTokens: boolean
  /** 缓存突变记录开关 */
  cacheDropsEnabled: boolean
  /** 命中率跌幅达到该百分点才记录 */
  cacheDropsThreshold: number
  /** 每个会话最多保留多少条突变记录 */
  cacheDropsMaxRecords: number
  /** 仅追加的请求不记突变（可能是上游缓存问题）；默认关闭 */
  cacheDropsIgnoreAppend: boolean
}

/** 允许按模型覆盖的字段；只放 token 相关项，界面与行为项保持全局。 */
export const MODEL_OVERRIDE_FIELDS = [
  "contextLimit",
  "triggerPercent",
  "nudgeGrowthTokens",
  "summaryBlockPercent",
  "summaryTotalPercent",
  "recentT1Blocks",
] as const

export type ModelOverrideField = (typeof MODEL_OVERRIDE_FIELDS)[number]

/** 单条模型覆盖：只写要改的字段，没写的继承全局默认。 */
export interface ModelOverride {
  /** 上下文窗口上限；不写就是模型原生窗口 */
  contextLimit?: ContextLimit
  triggerPercent?: number
  nudgeGrowthTokens?: number
  summaryBlockPercent?: number
  summaryTotalPercent?: number
  recentT1Blocks?: number
}

/** 合并后实际生效的设置：窗口一定存在（模型覆盖值或 "auto"）。 */
export type ScopedSettings = CompressionSettings & { readonly contextLimit: ContextLimit }

/** 模型身份；`providerID/id` 用于精确匹配，`id` 单独用于「仅模型名」匹配。 */
export interface ModelIdentity {
  readonly providerID: string
  readonly id: string
}

export interface Settings extends CompressionSettings {
  /** 按模型覆盖；键是 `providerID/modelID` 或单独的 `modelID`。空对象表示全部继承默认。 */
  models: Record<string, ModelOverride>
  /** 是否显示整块上下文面板 */
  enabled: boolean
  /** 面板是否展开（折叠后只剩标题行） */
  expanded: boolean
  /** 界面语言；auto 跟随系统 */
  locale: LocaleSetting
  /** 缓存记录区是否展开 */
  cacheExpanded: boolean
  /** 显示缓存折线图 */
  showCacheChart: boolean
  /** 折线图是否展开 */
  cacheChartExpanded: boolean
  /** 显示缓存日志 */
  showCacheLog: boolean
  /** 日志是否展开 */
  cacheLogExpanded: boolean
  /** 显示摘要块 */
  showSummaries: boolean
  /** 摘要区是否展开 */
  summariesExpanded: boolean
  /** 缓存突变分区是否展开 */
  cacheDropsExpanded: boolean
  /** 显示缓存突变分区 */
  showCacheDrops: boolean
  /** 已选择不再提醒 OpenCode 原生压缩仍开启 */
  nativeCompactionPromptDismissed: boolean
}
