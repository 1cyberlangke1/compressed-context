/**
 * 设置菜单动作与分组（叶子模块，无环）。
 *
 * 输入：无（纯常量声明）。
 * 输出：`SETTINGS_ACTIONS`、分组列表与 `ACTION_GROUPS` 归属表。
 * 预期：`options.ts`（菜单构建）与 `bindings.ts`（字段绑定）都只依赖本文件，
 *       不再互相导入；动作集合与分组归属由契约测试和声明表对账锁定。
 */

/** 设置菜单里所有可选 action；数组顺序即菜单顺序。 */
export const SETTINGS_ACTIONS = [
  "threshold",
  "nudge",
  "autoCompress",
  "enableCompressTool",
  "enableDecompressTool",
  "enableCheckpointTreeTool",
  "cacheDropsEnabled",
  "cacheDropsIgnoreAppend",
  "billingGuardEnabled",
  "blockPercent",
  "totalPercent",
  "recentT1Blocks",
  "cacheDropsThreshold",
  "cacheDropsMaxRecords",
  "summaryLanguage",
  "summaryFormat",
  "showTimeline",
  "showBlockTokens",
  "show",
  "showCacheChart",
  "showCacheLog",
  "showSummaries",
  "showCacheDrops",
  "decompressInlineMax",
  "decompressTempCap",
  "decompressTempMaxAgeHours",
  "decompressShowTokens",
  "language",
  "billingGuardPlacement",
] as const

export type SettingsAction = (typeof SETTINGS_ACTIONS)[number]

/** 设置分组：默认数值、摘要、开关、解压、界面。 */
export const SETTINGS_GROUPS = ["defaults", "summary", "switches", "decompress", "interface"] as const

export type SettingsGroup = (typeof SETTINGS_GROUPS)[number]

/** 设置第一层的入口：五个分组 + 按模型 + 检查更新。 */
export type SettingsSection = SettingsGroup | "models" | "update"

/** 每个动作属于哪个分组；用于分层菜单里过滤。 */
export const ACTION_GROUPS: Record<SettingsAction, SettingsGroup> = {
  threshold: "defaults",
  nudge: "defaults",
  blockPercent: "defaults",
  totalPercent: "defaults",
  recentT1Blocks: "defaults",
  summaryLanguage: "summary",
  summaryFormat: "summary",
  showTimeline: "summary",
  showBlockTokens: "summary",
  autoCompress: "switches",
  enableCompressTool: "switches",
  enableDecompressTool: "switches",
  enableCheckpointTreeTool: "switches",
  cacheDropsEnabled: "switches",
  cacheDropsIgnoreAppend: "switches",
  billingGuardEnabled: "switches",
  cacheDropsThreshold: "defaults",
  cacheDropsMaxRecords: "defaults",
  show: "interface",
  showCacheChart: "interface",
  showCacheLog: "interface",
  showSummaries: "interface",
  showCacheDrops: "interface",
  language: "interface",
  decompressInlineMax: "decompress",
  decompressTempCap: "decompress",
  decompressTempMaxAgeHours: "decompress",
  decompressShowTokens: "decompress",
  billingGuardPlacement: "interface",
}
