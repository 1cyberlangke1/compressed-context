/**
 * `compressed-context` 声明式设置分页构建器。
 *
 * 输入：当前设置、作用域（全局或某模型键）、当前窗口、文案与写回回调。
 * 输出：三大功能域分页（压缩 / 摘要 / 面板与缓存）的 `SettingsTab[]`。
 * 预期：
 *   1. 通过 `Record<SettingsAction, SettingsRow>` 穷举全部 27 个设置动作，漏写任一项编译期直接报错；
 *   2. 模型作用域下 6 个可覆盖字段自动切换读写目标至 `draft.models[scope]`，带 `↳`/`*` 徽章且支持 `r` 恢复继承；
 *   3. 父开关关闭时，旗下子项自动 `dimmed: true` 并带树形缩进，零冗余本地化提示。
 */

import { formatTokens } from "../../shared/format.ts"
import { normalizeSemanticEndpointUrl, type SemanticEndpointMode } from "../../shared/schema-kit.ts"
import {
  MAX_CACHE_DROPS_MAX_RECORDS,
  MAX_CACHE_DROPS_THRESHOLD,
  MAX_DECOMPRESS_INLINE_MAX,
  MAX_DECOMPRESS_TEMP_CAP,
  MAX_DECOMPRESS_TEMP_MAX_AGE_HOURS,
  MAX_NUDGE_GROWTH_TOKENS,
  MAX_TRIGGER_PERCENT,
  MIN_CACHE_DROPS_MAX_RECORDS,
  MIN_CACHE_DROPS_THRESHOLD,
  MIN_DECOMPRESS_INLINE_MAX,
  MIN_DECOMPRESS_TEMP_CAP,
  MIN_DECOMPRESS_TEMP_MAX_AGE_HOURS,
  MIN_TRIGGER_PERCENT,
  effectiveDecompressInlineMax,
  effectiveDecompressTempCap,
  effectiveDecompressTempMaxAgeHours,
  effectiveSummaryBlockPercent,
  effectiveSummaryLanguage,
  effectiveSummaryTotalPercent,
  maxSummaryPercent,
  parseTokenCount,
  percentToChars,
  triggerTokens,
  type LocaleSetting,
  type SummaryFormat,
  type SummaryLanguage,
} from "../../shared/settings.ts"
import { type SettingsAction } from "./actions.ts"
import {
  stepInPresets,
  stepLinear,
  type SettingsRow,
  type SettingsTab,
} from "./kit-types.ts"
import {
  INLINE_MAX_PRESETS,
  NUDGE_PRESETS,
  createTabBuilders,
  parseBoundedInt,
  parseNonNegativeInt,
  type BuildTabsInput,
} from "./tab-helpers.ts"

export { GLOBAL_SCOPE, type BuildTabsInput } from "./tab-helpers.ts"

/**
 * 输入：设置、文案、当前作用域、窗口大小与写回函数。
 * 输出：按「压缩 / 摘要 / 面板与缓存」三大功能域组装的声明式分页树。
 * 预期：全部 27 个设置动作通过穷举 `Record<SettingsAction, SettingsRow>` 构造，
 *       编译期保证零遗漏；模型作用域下可覆盖字段自动读写 `draft.models[scope]`。
 */
export function buildSettingsTabs(input: BuildTabsInput): readonly SettingsTab[] {
  const { settings, copy, updateSettings } = input
  const {
    scoped,
    activeWindow,
    toggleRow,
    writeNum,
    writeScoped,
    parseSummaryPct,
    stepperRow,
    langSelectRow,
    modelLimitRows,
  } = createTabBuilders(input)

  const triggerValue = scoped?.triggerPercent ?? settings.triggerPercent
  const nudgeValue = scoped?.nudgeGrowthTokens ?? settings.nudgeGrowthTokens
  const recentValue = scoped?.recentT1Blocks ?? settings.recentT1Blocks
  const blockPercentValue = scoped?.summaryBlockPercent ?? effectiveSummaryBlockPercent(settings)
  const totalPercentValue = scoped?.summaryTotalPercent ?? effectiveSummaryTotalPercent(settings)

  const triggerTok =
    activeWindow !== undefined ? triggerTokens(scoped ?? settings, activeWindow) : undefined

  const blockChars = percentToChars(blockPercentValue, activeWindow)
  const totalChars = percentToChars(totalPercentValue, activeWindow)

  const inlineMax = effectiveDecompressInlineMax(settings)
  const tempCap = effectiveDecompressTempCap(settings)
  const tempAge = effectiveDecompressTempMaxAgeHours(settings)
  const summaryLang = effectiveSummaryLanguage(settings)

  // 穷举映射：新增 SettingsAction 时若此处漏写，TypeScript 编译期直接拦截。
  const rowByAction: Record<SettingsAction, SettingsRow> = {
    autoCompress: toggleRow("autoCompress", copy.settings.autoCompress, "autoCompress"),
    threshold: stepperRow({
      id: "threshold",
      label: copy.settings.threshold,
      indent: 1,
      dimmed: !settings.autoCompress,
      field: "triggerPercent",
      display: `${triggerValue.toString()}%`,
      ...(triggerTok !== undefined ? { preview: formatTokens(triggerTok) } : {}),
      initialEdit: triggerValue.toString(),
      placeholder: "80",
      onStep: (delta) =>
        writeScoped("triggerPercent", stepLinear(triggerValue, delta, 5, MIN_TRIGGER_PERCENT, MAX_TRIGGER_PERCENT)),
      parse: (raw) => parseBoundedInt(raw, MIN_TRIGGER_PERCENT, MAX_TRIGGER_PERCENT),
      onCommit: (next) => writeScoped("triggerPercent", next),
    }),
    nudge: stepperRow({
      id: "nudge",
      label: copy.settings.nudgeGrowth,
      indent: 1,
      dimmed: !settings.enableCompressTool,
      field: "nudgeGrowthTokens",
      display: nudgeValue === 0 ? copy.settings.off : formatTokens(nudgeValue),
      initialEdit: nudgeValue === 0 ? "0" : formatTokens(nudgeValue),
      placeholder: "50k",
      onStep: (delta) => writeScoped("nudgeGrowthTokens", stepInPresets(NUDGE_PRESETS, nudgeValue, delta)),
      parse: (raw) =>
        raw.trim() === "0" ? 0 : parseTokenCount(raw, 1_000, MAX_NUDGE_GROWTH_TOKENS),
      onCommit: (next) => writeScoped("nudgeGrowthTokens", next),
    }),
    recentT1Blocks: stepperRow({
      id: "recentT1Blocks",
      label: copy.settings.recentT1Blocks,
      indent: 1,
      isLastChild: true,
      field: "recentT1Blocks",
      display: recentValue.toString(),
      ...(recentValue === 0 ? { preview: copy.settings.off } : {}),
      initialEdit: recentValue.toString(),
      placeholder: "2",
      onStep: (delta) => writeScoped("recentT1Blocks", Math.max(0, recentValue + delta)),
      parse: parseNonNegativeInt,
      onCommit: (next) => writeScoped("recentT1Blocks", next),
    }),
    enableCompressTool: toggleRow("enableCompressTool", copy.settings.enableCompressTool, "enableCompressTool"),
    enableSearchContextTool: toggleRow("enableSearchContextTool", copy.settings.enableSearchContextTool, "enableSearchContextTool"),
    searchSemanticEnabled: toggleRow("searchSemanticEnabled", copy.settings.searchSemanticEnabled, "searchSemanticEnabled", {
      indent: 1,
      dimmed: !settings.enableSearchContextTool,
    }),
    searchSemanticEndpointMode: {
      kind: "select",
      id: "searchSemanticEndpointMode",
      label: copy.settings.searchSemanticEndpointMode,
      indent: 1,
      dimmed: !settings.enableSearchContextTool || !settings.searchSemanticEnabled,
      value: settings.searchSemanticEndpointMode,
      display:
        settings.searchSemanticEndpointMode === "huggingface"
          ? copy.settings.searchSemanticEndpointHuggingFace
          : settings.searchSemanticEndpointMode === "hf-mirror"
            ? copy.settings.searchSemanticEndpointHfMirror
            : settings.searchSemanticEndpointMode === "custom"
              ? copy.settings.searchSemanticEndpointCustom
              : copy.settings.searchSemanticEndpointAuto,
      options: [
        { value: "auto", label: copy.settings.searchSemanticEndpointAuto, detail: "huggingface.co / hf-mirror.com" },
        { value: "huggingface", label: copy.settings.searchSemanticEndpointHuggingFace, detail: "https://huggingface.co" },
        { value: "hf-mirror", label: copy.settings.searchSemanticEndpointHfMirror, detail: "https://hf-mirror.com" },
        { value: "custom", label: copy.settings.searchSemanticEndpointCustom },
      ],
      onChange: (next) =>
        updateSettings((draft) => {
          draft.searchSemanticEndpointMode = next as SemanticEndpointMode
        }),
      onReset: () =>
        updateSettings((draft) => {
          draft.searchSemanticEndpointMode = "auto"
        }),
    },
    searchSemanticEndpointUrl: {
      kind: "text",
      id: "searchSemanticEndpointUrl",
      label: copy.settings.searchSemanticEndpointUrl,
      indent: 1,
      dimmed:
        !settings.enableSearchContextTool ||
        !settings.searchSemanticEnabled ||
        settings.searchSemanticEndpointMode !== "custom",
      display:
        settings.searchSemanticEndpointUrl.length > 0
          ? settings.searchSemanticEndpointUrl
          : copy.settings.searchSemanticEndpointUrlEmpty,
      initialEdit: settings.searchSemanticEndpointUrl,
      placeholder: "https://hf-mirror.com",
      validate: (raw) =>
        normalizeSemanticEndpointUrl(raw) === undefined
          ? copy.settings.searchSemanticEndpointUrlInvalid
          : undefined,
      onCommit: (next) => {
        const normalized = normalizeSemanticEndpointUrl(next)
        if (normalized === undefined) return
        return updateSettings((draft) => {
          draft.searchSemanticEndpointUrl = normalized
          if (normalized.length > 0) {
            draft.searchSemanticEndpointMode = "custom"
          }
        })
      },
      onReset: () =>
        updateSettings((draft) => {
          draft.searchSemanticEndpointUrl = ""
        }),
    },
    searchDefaultSort: {
      kind: "segment",
      id: "searchDefaultSort",
      label: copy.settings.searchDefaultSort,
      indent: 1,
      dimmed: !settings.enableSearchContextTool,
      value: settings.searchDefaultSort,
      options: [
        { value: "newest", label: copy.settings.searchSortNewest },
        { value: "relevance", label: copy.settings.searchSortRelevance },
      ],
      onChange: (next) => updateSettings((draft) => { draft.searchDefaultSort = next === "relevance" ? "relevance" : "newest" }),
    },
    decompressInlineMax: stepperRow({
      id: "decompressInlineMax",
      label: copy.settings.decompressInlineMax,
      indent: 1,
      dimmed: !settings.enableSearchContextTool,
      display: formatTokens(inlineMax),
      initialEdit: formatTokens(inlineMax),
      placeholder: "10k",
      onStep: (delta) => writeNum("decompressInlineMax", stepInPresets(INLINE_MAX_PRESETS, inlineMax, delta)),
      parse: (raw) => parseTokenCount(raw, MIN_DECOMPRESS_INLINE_MAX, MAX_DECOMPRESS_INLINE_MAX),
      onCommit: (next) => writeNum("decompressInlineMax", next),
    }),
    decompressTempCap: stepperRow({
      id: "decompressTempCap",
      label: copy.settings.decompressTempCap,
      indent: 1,
      dimmed: !settings.enableSearchContextTool,
      display: tempCap.toString(),
      initialEdit: tempCap.toString(),
      placeholder: "50",
      onStep: (delta) => writeNum("decompressTempCap", stepLinear(tempCap, delta, 10, MIN_DECOMPRESS_TEMP_CAP, MAX_DECOMPRESS_TEMP_CAP)),
      parse: (raw) => parseBoundedInt(raw, MIN_DECOMPRESS_TEMP_CAP, MAX_DECOMPRESS_TEMP_CAP),
      onCommit: (next) => writeNum("decompressTempCap", next),
    }),
    decompressTempMaxAgeHours: stepperRow({
      id: "decompressTempMaxAgeHours",
      label: copy.settings.decompressTempMaxAgeHours,
      indent: 1,
      dimmed: !settings.enableSearchContextTool,
      display: `${tempAge.toString()}h`,
      initialEdit: tempAge.toString(),
      placeholder: "24",
      onStep: (delta) =>
        writeNum("decompressTempMaxAgeHours", stepLinear(tempAge, delta, 6, MIN_DECOMPRESS_TEMP_MAX_AGE_HOURS, MAX_DECOMPRESS_TEMP_MAX_AGE_HOURS)),
      parse: (raw) => parseBoundedInt(raw, MIN_DECOMPRESS_TEMP_MAX_AGE_HOURS, MAX_DECOMPRESS_TEMP_MAX_AGE_HOURS),
      onCommit: (next) => writeNum("decompressTempMaxAgeHours", next),
    }),
    decompressShowTokens: toggleRow("decompressShowTokens", copy.settings.decompressShowTokens, "decompressShowTokens", {
      indent: 1,
      isLastChild: true,
      dimmed: !settings.enableSearchContextTool,
    }),
    blockPercent: stepperRow({
      id: "blockPercent",
      label: copy.settings.summaryBlockPercent,
      field: "summaryBlockPercent",
      display: `${blockPercentValue.toString()}%`,
      ...(blockChars !== undefined ? { preview: `≈${formatTokens(blockChars)}` } : {}),
      initialEdit: `${blockPercentValue.toString()}%`,
      placeholder: "3%",
      onStep: (delta) => writeScoped("summaryBlockPercent", stepLinear(blockPercentValue, delta, 1, 1, maxSummaryPercent(activeWindow))),
      parse: parseSummaryPct,
      onCommit: (next) => writeScoped("summaryBlockPercent", next),
    }),
    totalPercent: stepperRow({
      id: "totalPercent",
      label: copy.settings.summaryTotalPercent,
      field: "summaryTotalPercent",
      display: `${totalPercentValue.toString()}%`,
      ...(totalChars !== undefined ? { preview: `≈${formatTokens(totalChars)}` } : {}),
      initialEdit: `${totalPercentValue.toString()}%`,
      placeholder: "10%",
      onStep: (delta) => writeScoped("summaryTotalPercent", stepLinear(totalPercentValue, delta, 5, 1, maxSummaryPercent(activeWindow))),
      parse: parseSummaryPct,
      onCommit: (next) => writeScoped("summaryTotalPercent", next),
    }),
    summaryFormat: {
      kind: "segment",
      id: "summaryFormat",
      label: copy.settings.summaryFormat,
      value: settings.summaryFormat,
      options: [
        { value: "json", label: copy.settings.summaryFormatJson },
        { value: "markdown", label: "MD" },
        { value: "babel", label: copy.settings.summaryFormatBabel },
      ],
      onChange: (next) => updateSettings((draft) => { draft.summaryFormat = next as SummaryFormat }),
    },
    summaryLanguage: langSelectRow("summaryLanguage", copy.settings.summaryLanguage, summaryLang, (next) =>
      updateSettings((draft) => { draft.summaryLanguage = next as SummaryLanguage }),
    ),
    showTimeline: toggleRow("showTimeline", copy.settings.showTimeline, "showTimeline"),
    showBlockTokens: toggleRow("showBlockTokens", copy.settings.showBlockTokens, "showBlockTokens"),
    show: toggleRow("show", copy.settings.show, "enabled"),
    showCompactionProgress: toggleRow("showCompactionProgress", copy.settings.showCompactionProgress, "showCompactionProgress", { indent: 1, dimmed: !settings.enabled }),
    showBackgroundProgress: toggleRow("showBackgroundProgress", copy.settings.showBackgroundProgress, "showBackgroundProgress", { indent: 1, dimmed: !settings.enabled }),
    showSummaries: toggleRow("showSummaries", copy.settings.showSummaries, "showSummaries", { indent: 1, dimmed: !settings.enabled }),
    showCacheChart: toggleRow("showCacheChart", copy.settings.showCacheChart, "showCacheChart", { indent: 1, dimmed: !settings.enabled }),
    showCacheLog: toggleRow("showCacheLog", copy.settings.showCacheLog, "showCacheLog", { indent: 1, dimmed: !settings.enabled }),
    showCacheDrops: toggleRow("showCacheDrops", copy.settings.cacheDropsShow, "showCacheDrops", { indent: 1, isLastChild: true, dimmed: !settings.enabled }),
    cacheDropsEnabled: toggleRow("cacheDropsEnabled", copy.settings.cacheDropsEnabled, "cacheDropsEnabled"),
    cacheDropsThreshold: stepperRow({
      id: "cacheDropsThreshold",
      label: copy.settings.cacheDropsThreshold,
      indent: 1,
      dimmed: !settings.cacheDropsEnabled,
      display: `${settings.cacheDropsThreshold.toString()}pp`,
      initialEdit: settings.cacheDropsThreshold.toString(),
      placeholder: "10",
      onStep: (delta) =>
        writeNum("cacheDropsThreshold", stepLinear(settings.cacheDropsThreshold, delta, 5, MIN_CACHE_DROPS_THRESHOLD, MAX_CACHE_DROPS_THRESHOLD)),
      parse: (raw) => parseBoundedInt(raw, MIN_CACHE_DROPS_THRESHOLD, MAX_CACHE_DROPS_THRESHOLD),
      onCommit: (next) => writeNum("cacheDropsThreshold", next),
    }),
    cacheDropsMaxRecords: stepperRow({
      id: "cacheDropsMaxRecords",
      label: copy.settings.cacheDropsMaxRecords,
      indent: 1,
      dimmed: !settings.cacheDropsEnabled,
      display: settings.cacheDropsMaxRecords.toString(),
      initialEdit: settings.cacheDropsMaxRecords.toString(),
      placeholder: "100",
      onStep: (delta) =>
        writeNum("cacheDropsMaxRecords", stepLinear(settings.cacheDropsMaxRecords, delta, 20, MIN_CACHE_DROPS_MAX_RECORDS, MAX_CACHE_DROPS_MAX_RECORDS)),
      parse: (raw) => parseBoundedInt(raw, MIN_CACHE_DROPS_MAX_RECORDS, MAX_CACHE_DROPS_MAX_RECORDS),
      onCommit: (next) => writeNum("cacheDropsMaxRecords", next),
    }),
    cacheDropsIgnoreAppend: toggleRow("cacheDropsIgnoreAppend", copy.settings.cacheDropsIgnoreAppend, "cacheDropsIgnoreAppend", {
      indent: 1,
      isLastChild: true,
      dimmed: !settings.cacheDropsEnabled,
    }),
    language: langSelectRow("language", copy.settings.language, settings.locale, (next) =>
      updateSettings((draft) => { draft.locale = next as LocaleSetting }),
    ),
  }

  return [
    {
      id: "compression",
      label: copy.settings.categories.compression,
      rows: [
        ...modelLimitRows,
        rowByAction.autoCompress,
        rowByAction.threshold,
        rowByAction.nudge,
        rowByAction.recentT1Blocks,
        { kind: "header", id: "header-tools", label: copy.settings.toolsHeader },
        rowByAction.enableCompressTool,
        rowByAction.enableSearchContextTool,
        rowByAction.searchSemanticEnabled,
        rowByAction.searchSemanticEndpointMode,
        rowByAction.searchSemanticEndpointUrl,
        rowByAction.searchDefaultSort,
        rowByAction.decompressInlineMax,
        rowByAction.decompressTempCap,
        rowByAction.decompressTempMaxAgeHours,
        rowByAction.decompressShowTokens,
      ],
    },
    {
      id: "summary",
      label: copy.settings.categories.summary,
      rows: [
        rowByAction.blockPercent,
        rowByAction.totalPercent,
        rowByAction.summaryFormat,
        rowByAction.summaryLanguage,
        rowByAction.showTimeline,
        rowByAction.showBlockTokens,
      ],
    },
    {
      id: "panel",
      label: copy.settings.categories.panel,
      rows: [
        rowByAction.show,
        rowByAction.showCompactionProgress,
        rowByAction.showBackgroundProgress,
        rowByAction.showSummaries,
        rowByAction.showCacheChart,
        rowByAction.showCacheLog,
        rowByAction.showCacheDrops,
        {
          kind: "note",
          id: "note-sidebar-legend",
          text: copy.settings.sidebarLegend,
          indent: 1,
          dimmed: !settings.enabled,
        },
        rowByAction.cacheDropsEnabled,
        rowByAction.cacheDropsThreshold,
        rowByAction.cacheDropsMaxRecords,
        rowByAction.cacheDropsIgnoreAppend,
        {
          kind: "note",
          id: "note-drops-legend",
          text: copy.settings.dropsLegend,
          indent: 1,
          dimmed: !settings.cacheDropsEnabled,
        },
        rowByAction.language,
      ],
    },
  ]
}
