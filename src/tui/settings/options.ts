import type { DialogSelectOption } from "@opencode/plugin/tui/context"

import { formatTokens } from "../../shared/format.ts"
import type { Messages } from "../../i18n/index.ts"
import {
  effectiveDecompressInlineMax,
  effectiveDecompressTempCap,
  effectiveDecompressTempMaxAgeHours,
  effectiveSummaryBlockPercent,
  effectiveSummaryLanguage,
  effectiveSummaryTotalPercent,
  percentToChars,
  type Settings,
} from "../../shared/settings.ts"
import type { UpdateEntryState } from "../update-entry.ts"

/** 输入：设置；输出：当前语言标签；预期：用于设置菜单右侧的当前值。 */
export function localeLabel(settings: Settings, copy: Messages): string {
  if (settings.locale === "auto") return copy.settings.auto
  if (settings.locale === "zh") return copy.languages.zh
  return copy.languages.en
}

/** 输入：设置；输出：当前摘要语言标签。 */
export function summaryLanguageLabel(settings: Settings, copy: Messages): string {
  const language = effectiveSummaryLanguage(settings)
  if (language === "zh") return copy.languages.zh
  if (language === "en") return copy.languages.en
  return copy.settings.auto
}

/** 输入：百分比 + 窗口；输出：`10% ≈ 20k` 这样的标签。 */
export function percentLabel(percent: number, window: number | undefined): string {
  const chars = percentToChars(percent, window)
  return chars === undefined
    ? `${percent.toString()}%`
    : `${percent.toString()}% ≈ ${formatTokens(chars)}`
}

/** 输入：设置；输出：主动压缩提醒间隔标签；0 显示为关闭。 */
export function nudgeLabel(settings: Settings, copy: Messages): string {
  return settings.nudgeGrowthTokens === 0 ? copy.settings.off : formatTokens(settings.nudgeGrowthTokens)
}

/** 输入：设置；输出：当前摘要格式标签。 */
export function summaryFormatLabel(settings: Settings, copy: Messages): string {
  if (settings.summaryFormat === "babel") return copy.settings.summaryFormatBabel
  return settings.summaryFormat === "markdown"
    ? copy.settings.summaryFormatMarkdown
    : copy.settings.summaryFormatJson
}

/** 设置菜单里所有可选 action；options.ts 与 settings.tsx 共用。 */
export const SETTINGS_ACTIONS = [
  "threshold",
  "nudge",
  "autoCompress",
  "enableCompressTool",
  "enableDecompressTool",
  "enableCheckpointTreeTool",
  "cacheDropsEnabled",
  "cacheDropsIgnoreAppend",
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
] as const

export type SettingsAction = (typeof SETTINGS_ACTIONS)[number]

/** `Settings` 每个键到 TUI 菜单的绑定；定义在 bindings.ts，此处再导出保持既有导入路径不变。 */
export { SETTING_UI_BINDINGS, type SettingUiBinding } from "./bindings.ts"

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
}

/** 输入：全部选项 + 分组；输出：该分组的选项。预期：保持原有顺序。 */
export function itemsOfGroup(
  options: readonly DialogSelectOption<SettingsAction>[],
  group: SettingsGroup,
): readonly DialogSelectOption<SettingsAction>[] {
  return options.filter((option) => ACTION_GROUPS[option.value] === group)
}

/**
 * 输入：分组与全部设置选项。
 * 输出：按子菜单顺序自动拼接的「项1 · 项2 · …」摘要文本。
 * 预期：第一层摘要与第二层子菜单共享同一数据源，新增开关/选项时无需手动同步列表。
 */
function groupFooter(
  allOptions: readonly DialogSelectOption<SettingsAction>[],
  group: SettingsGroup,
): string {
  return itemsOfGroup(allOptions, group)
    .map((option) => option.footer ?? "")
    .filter((text) => text.length > 0)
    .join(" · ")
}

/**
 * 输入：设置 + 文案 + 当前模型。
 * 输出：设置第一层：默认设置 / 按模型 / 摘要 / 开关 / 解压 / 界面 / 检查更新。
 * 预期：只有「默认设置」是与模型相关的数值项；开关与界面显示各自独立入口；
 *       检查更新固定放最后，标题与结果状态由最近一次检查决定。
 */
export function buildSectionOptions(input: {
  readonly settings: Settings
  readonly copy: Messages
  readonly updateEntry: UpdateEntryState
  readonly currentModel?: string
}): readonly DialogSelectOption<SettingsSection>[] {
  const { settings, copy } = input
  const allOptions = buildSettingsOptions({ settings, copy, window: undefined })
  const block = effectiveSummaryBlockPercent(settings)
  const total = effectiveSummaryTotalPercent(settings)
  const nudge = settings.nudgeGrowthTokens === 0 ? copy.settings.off : formatTokens(settings.nudgeGrowthTokens)
  return [
    {
      title: copy.settings.categories.defaults,
      value: "defaults",
      footer: `${settings.triggerPercent.toString()}% · ${nudge} · ${block.toString()}%/${total.toString()}% · ${settings.recentT1Blocks.toString()}`,
    },
    {
      title: copy.settings.sectionModel,
      value: "models",
      footer: input.currentModel ?? copy.settings.overrideNone,
    },
    {
      title: copy.settings.categories.summary,
      value: "summary",
      footer: groupFooter(allOptions, "summary"),
    },
    {
      title: copy.settings.categories.switches,
      value: "switches",
      footer: groupFooter(allOptions, "switches"),
    },
    {
      title: copy.settings.categories.decompress,
      value: "decompress",
      footer: groupFooter(allOptions, "decompress"),
    },
    {
      title: copy.settings.categories.interface,
      value: "interface",
      footer: groupFooter(allOptions, "interface"),
    },
    { value: "update", ...input.updateEntry },
  ]
}

/**
 * 输入：设置 + 文案 + 当前模型 + 当前模型校准系数摘要。
 * 输出：按模型第一层的三项：当前模型 / 模型覆盖 / 校准系数。
 * 预期：没有当前模型时右侧显示「未识别」，点进去退回选择器。
 */
export function buildModelSectionOptions(input: {
  readonly settings: Settings
  readonly copy: Messages
  readonly currentModel?: string
  readonly calibration?: string
}): readonly DialogSelectOption<"current" | "overrides" | "calibration">[] {
  const { settings, copy } = input
  return [
    {
      title: copy.settings.modelCurrent,
      value: "current",
      footer: input.currentModel ?? copy.settings.overrideNone,
    },
    {
      title: copy.settings.modelOverrides,
      value: "overrides",
      footer: copy.settings.modelsConfigured(Object.keys(settings.models).length),
    },
    {
      title: copy.settings.calibration,
      value: "calibration",
      footer: input.calibration ?? copy.settings.calibrationUnset,
    },
  ]
}

/** `Settings` 的布尔键；从设置类型自动推导，新增布尔字段时无需手工同步开关列表。 */
type BooleanSettingKey = {
  [K in keyof Settings]-?: Settings[K] extends boolean ? K : never
}[keyof Settings]

/** 设置菜单里可切换的布尔项：动作名同时也是 `Settings` 布尔键的项。 */
export type ToggleSetting = Extract<SettingsAction, BooleanSettingKey>

/**
 * 输入：当前设置 + 文案 + 已解析窗口。
 * 输出：按「压缩 / 摘要 / 面板 / 解压 / 界面」分组的设置菜单项。
 * 预期：纯函数，方便单测；dialog 会按 category 渲染分组标题。
 */
export function buildSettingsOptions(input: {
  readonly settings: Settings
  readonly copy: Messages
  readonly window: number | undefined
}): readonly DialogSelectOption<SettingsAction>[] {
  const { settings, copy, window } = input
  const onOff = (value: boolean): string => (value ? copy.settings.on : copy.settings.off)
  /** 输入：布尔动作 + 标题；输出：一个布尔开关项（右侧值取同名设置键，分组取 ACTION_GROUPS）。 */
  const toggle = (value: ToggleSetting, title: string): DialogSelectOption<SettingsAction> => ({
    title,
    value,
    footer: onOff(settings[value]),
    category: copy.settings.categories[ACTION_GROUPS[value]],
  })
  // 穷举校验：Record<SettingsAction, ...> 漏掉任一动作时编译期报错；
  // 输出顺序由 SETTINGS_ACTIONS 决定（该数组即菜单顺序），与重构前逐项一致。
  const byAction: Record<SettingsAction, DialogSelectOption<SettingsAction>> = {
    threshold: {
      title: copy.settings.threshold,
      value: "threshold",
      footer: `${settings.triggerPercent.toString()}%`,
      category: copy.settings.categories.defaults,
    },
    nudge: {
      title: copy.settings.nudgeGrowth,
      value: "nudge",
      footer: nudgeLabel(settings, copy),
      category: copy.settings.categories.defaults,
    },
    autoCompress: toggle("autoCompress", copy.settings.autoCompress),
    enableCompressTool: toggle("enableCompressTool", copy.settings.enableCompressTool),
    enableDecompressTool: toggle("enableDecompressTool", copy.settings.enableDecompressTool),
    enableCheckpointTreeTool: toggle("enableCheckpointTreeTool", copy.settings.enableCheckpointTreeTool),
    cacheDropsEnabled: toggle("cacheDropsEnabled", copy.settings.cacheDropsEnabled),
    cacheDropsIgnoreAppend: toggle("cacheDropsIgnoreAppend", copy.settings.cacheDropsIgnoreAppend),
    blockPercent: {
      title: copy.settings.summaryBlockPercent,
      value: "blockPercent",
      footer: percentLabel(effectiveSummaryBlockPercent(settings), window),
      category: copy.settings.categories.defaults,
    },
    totalPercent: {
      title: copy.settings.summaryTotalPercent,
      value: "totalPercent",
      footer: percentLabel(effectiveSummaryTotalPercent(settings), window),
      category: copy.settings.categories.defaults,
    },
    recentT1Blocks: {
      title: copy.settings.recentT1Blocks,
      value: "recentT1Blocks",
      footer: settings.recentT1Blocks.toString(),
      category: copy.settings.categories.defaults,
    },
    cacheDropsThreshold: {
      title: copy.settings.cacheDropsThreshold,
      value: "cacheDropsThreshold",
      footer: `${settings.cacheDropsThreshold.toString()}pp`,
      category: copy.settings.categories.defaults,
    },
    cacheDropsMaxRecords: {
      title: copy.settings.cacheDropsMaxRecords,
      value: "cacheDropsMaxRecords",
      footer: settings.cacheDropsMaxRecords.toString(),
      category: copy.settings.categories.defaults,
    },
    summaryLanguage: {
      title: copy.settings.summaryLanguage,
      value: "summaryLanguage",
      footer: summaryLanguageLabel(settings, copy),
      category: copy.settings.categories.summary,
    },
    summaryFormat: {
      title: copy.settings.summaryFormat,
      value: "summaryFormat",
      footer: summaryFormatLabel(settings, copy),
      category: copy.settings.categories.summary,
    },
    showTimeline: toggle("showTimeline", copy.settings.showTimeline),
    showBlockTokens: toggle("showBlockTokens", copy.settings.showBlockTokens),
    show: {
      title: copy.settings.show,
      value: "show",
      footer: onOff(settings.enabled),
      category: copy.settings.categories.interface,
    },
    showCacheChart: toggle("showCacheChart", copy.settings.showCacheChart),
    showCacheLog: toggle("showCacheLog", copy.settings.showCacheLog),
    showSummaries: toggle("showSummaries", copy.settings.showSummaries),
    showCacheDrops: toggle("showCacheDrops", copy.settings.cacheDropsShow),
    decompressInlineMax: {
      title: copy.settings.decompressInlineMax,
      value: "decompressInlineMax",
      footer: formatTokens(effectiveDecompressInlineMax(settings)),
      category: copy.settings.categories.decompress,
    },
    decompressTempCap: {
      title: copy.settings.decompressTempCap,
      value: "decompressTempCap",
      footer: effectiveDecompressTempCap(settings).toString(),
      category: copy.settings.categories.decompress,
    },
    decompressTempMaxAgeHours: {
      title: copy.settings.decompressTempMaxAgeHours,
      value: "decompressTempMaxAgeHours",
      footer: `${effectiveDecompressTempMaxAgeHours(settings).toString()}h`,
      category: copy.settings.categories.decompress,
    },
    decompressShowTokens: toggle("decompressShowTokens", copy.settings.decompressShowTokens),
    language: {
      title: copy.settings.language,
      value: "language",
      footer: localeLabel(settings, copy),
      category: copy.settings.categories.interface,
    },
  }
  return SETTINGS_ACTIONS.map((action) => byAction[action]).map((option) => ({
    ...option,
    // 分类按动作所属分组统一覆盖，避免某项被塞进错误的分区。
    category: copy.settings.categories[ACTION_GROUPS[option.value]],
  }))
}
