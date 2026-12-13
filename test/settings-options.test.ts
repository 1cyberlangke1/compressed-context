import { describe, expect, it } from "vitest"
import { RGBA } from "@opentui/core"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts"
import { PLUGIN_VERSION } from "../src/shared/version.ts"
import {
  SETTINGS_ACTIONS,
  SETTING_UI_BINDINGS,
  buildModelSectionOptions,
  buildSectionOptions,
  buildSettingsOptions,
  itemsOfGroup,
  percentLabel,
} from "../src/tui/settings/options.ts"
import { updateEntryState } from "../src/tui/update-entry.ts"

const copy = resolveMessages("zh")
const COLORS = {
  warning: RGBA.fromInts(255, 193, 7, 255),
  error: RGBA.fromInts(255, 0, 0, 255),
}

describe("buildSettingsOptions", () => {
  it("按压缩/摘要/面板/解压/界面分组", () => {
    const options = buildSettingsOptions({ settings: DEFAULT_SETTINGS, copy, window: 200_000 })
    expect(options.map((option) => option.value)).toEqual([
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
    ])
    expect(new Set(options.map((option) => option.category))).toEqual(
      new Set(["默认设置", "摘要", "开关", "解压", "界面"]),
    )
  })

  it("包含缓存与摘要显示开关", () => {
    const values = buildSettingsOptions({ settings: DEFAULT_SETTINGS, copy, window: 200_000 }).map(
      (option) => option.value,
    )
    expect(values).toContain("showCacheChart")
    expect(values).toContain("showCacheLog")
    expect(values).toContain("showSummaries")
  })

  it("SETTING_UI_BINDINGS 键与 DEFAULT_SETTINGS 完全一致", () => {
    expect(Object.keys(SETTING_UI_BINDINGS).sort()).toEqual(Object.keys(DEFAULT_SETTINGS).sort())
  })

  it("SETTING_UI_BINDINGS 的 action 项与 SETTINGS_ACTIONS 双向一致", () => {
    const boundActions = Object.values(SETTING_UI_BINDINGS)
      .filter((binding) => binding.kind === "action")
      .map((binding) => binding.action)
    expect(new Set(boundActions)).toEqual(new Set(SETTINGS_ACTIONS))
    expect(boundActions).toHaveLength(SETTINGS_ACTIONS.length)
  })

  it("SETTINGS_ACTIONS 与菜单项完全一致", () => {
    const options = buildSettingsOptions({ settings: DEFAULT_SETTINGS, copy, window: 200_000 })
    expect(new Set(options.map((option) => option.value))).toEqual(new Set(SETTINGS_ACTIONS))
  })

  it("footer 显示开关与上限", () => {
    const options = buildSettingsOptions({
      settings: { ...DEFAULT_SETTINGS, showCacheChart: false, showSummaries: false },
      copy,
      window: 32_000,
    })
    expect(options.find((option) => option.value === "showCacheChart")?.footer).toBe("关")
    expect(options.find((option) => option.value === "showSummaries")?.footer).toBe("关")
    // 缓存日志默认关闭（DEFAULT_SHOW_CACHE_LOG=false）。
    expect(options.find((option) => option.value === "showCacheLog")?.footer).toBe("关")
  })
})

describe("percentLabel", () => {
  it("百分比标签带窗口换算", () => {
    expect(percentLabel(10, 200_000)).toBe("10% ≈ 20k")
    expect(percentLabel(10, undefined)).toBe("10%")
  })
})

describe("三层菜单", () => {
  it("第一层是默认设置 / 按模型 / 摘要 / 开关 / 解压 / 界面 / 检查更新", () => {
    const sections = buildSectionOptions({
      settings: DEFAULT_SETTINGS,
      copy,
      updateEntry: updateEntryState(copy, undefined, COLORS),
      currentModel: "[google]gemini-3-pro",
    })
    expect(sections.map((section) => section.value)).toEqual([
      "defaults",
      "models",
      "summary",
      "switches",
      "decompress",
      "interface",
      "update",
    ])
    expect(sections[0]?.title).toBe("默认设置")
    // 默认设置 footer 完整包含四组参数（阈值 · 提醒 · 预算 · 保留块），顺序与子菜单内严格一致
    expect(sections[0]?.footer).toBe("80% · 50k · 10%/50% · 2")
    expect(sections[1]?.footer).toBe("[google]gemini-3-pro")
    // 摘要分类包含完整四项（语言 · 格式 · 时间线 · 块头估算）
    expect(sections[2]?.footer).toBe("自动 · Markdown · 关 · 关")
    // 开关分类与界面分类从子菜单自动推导状态流，保证新增开关不会漏项
    expect(sections[3]?.footer).toBe("开 · 开 · 开 · 开 · 关 · 关 · 开")
    // 解压分类完整包含四项（内联上限 · 临时文件上限 · 保留时间 · 估算标记）
    expect(sections[4]?.footer).toBe("10k · 50 · 24h · 开")
    expect(sections[5]?.footer).toBe("开 · 开 · 关 · 开 · 开 · 自动 · 自动")
    expect(sections.at(-1)?.title).toBe(`${copy.update.checkUpdates} v${PLUGIN_VERSION}`)
    expect(sections.at(-1)?.footer).toBeUndefined()
  })

  it("默认设置只放数值项，不含开关与显示", () => {
    const all = buildSettingsOptions({ settings: DEFAULT_SETTINGS, copy, window: 200_000 })
    expect(itemsOfGroup(all, "defaults").map((option) => option.value)).toEqual([
      "threshold",
      "nudge",
      "blockPercent",
      "totalPercent",
      "recentT1Blocks",
      "cacheDropsThreshold",
      "cacheDropsMaxRecords",
    ])
    expect(itemsOfGroup(all, "switches").map((option) => option.value)).toEqual([
      "autoCompress",
      "enableCompressTool",
      "enableDecompressTool",
      "enableCheckpointTreeTool",
      "cacheDropsEnabled",
      "cacheDropsIgnoreAppend",
      "billingGuardEnabled",
    ])
    expect(itemsOfGroup(all, "interface").map((option) => option.value)).toEqual([
      "show",
      "showCacheChart",
      "showCacheLog",
      "showSummaries",
      "showCacheDrops",
      "language",
      "billingGuardPlacement",
    ])
  })

  it("所有分组加起来不漏项", () => {
    const all = buildSettingsOptions({ settings: DEFAULT_SETTINGS, copy, window: 200_000 })
    const total = (["defaults", "summary", "switches", "decompress", "interface"] as const).reduce(
      (sum, group) => sum + itemsOfGroup(all, group).length,
      0,
    )
    expect(total).toBe(all.length)
  })

  it("按模型第一层显示当前模型、覆盖数量与校准系数", () => {
    const options = buildModelSectionOptions({
      settings: { ...DEFAULT_SETTINGS, models: { "google/gemini-3-pro": { triggerPercent: 85 } } },
      copy,
      currentModel: "[google]gemini-3-pro",
      calibration: "1.36 / 0.19 · 12",
    })
    expect(options.map((option) => option.value)).toEqual(["current", "overrides", "calibration"])
    expect(options[1]?.footer).toBe("1 条")
    expect(options[2]?.footer).toBe("1.36 / 0.19 · 12")
  })
})
