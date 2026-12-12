/**
 * 输入：无（纯数据声明）。
 * 输出：`SettingUiBinding` 类型与 `SETTING_UI_BINDINGS` 绑定表。
 * 预期：与 `Settings` 键穷举对应，新增 Settings 字段而漏登记时编译期报错。
 */

import type { Settings } from "../../shared/settings.ts"
import type { SettingsAction } from "./options.ts"

/**
 * 输入：Settings 的任一键。
 * 输出：该键在 TUI 设置菜单中的绑定方式——普通动作、按模型分区入口，
 *       或仅本地 UI 状态（折叠态 / 已关闭提醒，不进设置菜单）。
 * 预期：与 `Settings` 穷举对应，新增 Settings 字段而漏登记时编译期报错。
 */
export type SettingUiBinding =
  | { readonly kind: "action"; readonly action: SettingsAction }
  | { readonly kind: "section"; readonly section: "models" }
  | { readonly kind: "ui-state"; readonly reason: string }

/** `Settings` 每个键到 TUI 菜单的绑定；`satisfies` 保证与 `Settings` 键穷举一致。 */
export const SETTING_UI_BINDINGS = {
  triggerPercent: { kind: "action", action: "threshold" },
  nudgeGrowthTokens: { kind: "action", action: "nudge" },
  summaryBlockPercent: { kind: "action", action: "blockPercent" },
  summaryTotalPercent: { kind: "action", action: "totalPercent" },
  recentT1Blocks: { kind: "action", action: "recentT1Blocks" },
  summaryLanguage: { kind: "action", action: "summaryLanguage" },
  summaryFormat: { kind: "action", action: "summaryFormat" },
  autoCompress: { kind: "action", action: "autoCompress" },
  enableCompressTool: { kind: "action", action: "enableCompressTool" },
  enableDecompressTool: { kind: "action", action: "enableDecompressTool" },
  enableCheckpointTreeTool: { kind: "action", action: "enableCheckpointTreeTool" },
  showTimeline: { kind: "action", action: "showTimeline" },
  showBlockTokens: { kind: "action", action: "showBlockTokens" },
  decompressInlineMax: { kind: "action", action: "decompressInlineMax" },
  decompressTempCap: { kind: "action", action: "decompressTempCap" },
  decompressTempMaxAgeHours: { kind: "action", action: "decompressTempMaxAgeHours" },
  decompressShowTokens: { kind: "action", action: "decompressShowTokens" },
  cacheDropsEnabled: { kind: "action", action: "cacheDropsEnabled" },
  cacheDropsThreshold: { kind: "action", action: "cacheDropsThreshold" },
  cacheDropsMaxRecords: { kind: "action", action: "cacheDropsMaxRecords" },
  cacheDropsIgnoreAppend: { kind: "action", action: "cacheDropsIgnoreAppend" },
  models: { kind: "section", section: "models" },
  enabled: { kind: "action", action: "show" },
  expanded: { kind: "ui-state", reason: "面板折叠态，仅控制侧栏展开/收起，不进设置菜单" },
  locale: { kind: "action", action: "language" },
  cacheExpanded: { kind: "ui-state", reason: "缓存记录区折叠态，仅控制侧栏该区展开/收起，不进设置菜单" },
  showCacheChart: { kind: "action", action: "showCacheChart" },
  cacheChartExpanded: { kind: "ui-state", reason: "缓存折线图折叠态，仅控制侧栏该区展开/收起，不进设置菜单" },
  showCacheLog: { kind: "action", action: "showCacheLog" },
  cacheLogExpanded: { kind: "ui-state", reason: "缓存日志折叠态，仅控制侧栏该区展开/收起，不进设置菜单" },
  showSummaries: { kind: "action", action: "showSummaries" },
  summariesExpanded: { kind: "ui-state", reason: "摘要区折叠态，仅控制侧栏该区展开/收起，不进设置菜单" },
  cacheDropsExpanded: { kind: "ui-state", reason: "缓存突变区折叠态，仅控制侧栏该区展开/收起，不进设置菜单" },
  showCacheDrops: { kind: "action", action: "showCacheDrops" },
  nativeCompactionPromptDismissed: {
    kind: "ui-state",
    reason: "已关闭原生压缩提醒的一次性本地状态，关闭后不再弹出提示，不进设置菜单",
  },
} as const satisfies Record<keyof Settings, SettingUiBinding>
