import { describe, expect, it } from "vitest"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts"
import { SETTINGS_ACTIONS } from "../src/tui/settings/actions.ts"
import { SETTING_UI_BINDINGS } from "../src/tui/settings/bindings.ts"
import { auditSettingsTabs, isFocusableRow } from "../src/tui/settings/kit-types.ts"
import { GLOBAL_SCOPE, buildSettingsTabs } from "../src/tui/settings/tabs.ts"

const copy = resolveMessages("zh")
const noopUpdate = (): Promise<void> => Promise.resolve()

describe("buildSettingsTabs", () => {
  it("按压缩 / 摘要 / 面板三大功能域分页且覆盖全部 27 个动作", () => {
    const tabs = buildSettingsTabs({
      settings: DEFAULT_SETTINGS,
      copy,
      scope: GLOBAL_SCOPE,
      windowTokens: 200_000,
      updateSettings: noopUpdate,
    })
    expect(tabs.map((tab) => tab.id)).toEqual(["compression", "summary", "panel"])
    const ids = tabs.flatMap((tab) => tab.rows.filter(isFocusableRow).map((row) => row.id))
    expect(new Set(ids)).toEqual(new Set(SETTINGS_ACTIONS))
    expect(ids).toHaveLength(SETTINGS_ACTIONS.length)
    expect(auditSettingsTabs(tabs)).toEqual([])
  })

  it("SETTING_UI_BINDINGS 键与 DEFAULT_SETTINGS、SETTINGS_ACTIONS 双向一致", () => {
    expect(Object.keys(SETTING_UI_BINDINGS).sort()).toEqual(Object.keys(DEFAULT_SETTINGS).sort())
    const boundActions = Object.values(SETTING_UI_BINDINGS)
      .filter((binding) => binding.kind === "action")
      .map((binding) => binding.action)
    expect(new Set(boundActions)).toEqual(new Set(SETTINGS_ACTIONS))
    expect(boundActions).toHaveLength(SETTINGS_ACTIONS.length)
  })

  it("父开关关闭时子项自动 dimmed", () => {
    const tabs = buildSettingsTabs({
      settings: { ...DEFAULT_SETTINGS, enabled: false, autoCompress: false },
      copy,
      scope: GLOBAL_SCOPE,
      windowTokens: 200_000,
      updateSettings: noopUpdate,
    })
    const compression = tabs.find((tab) => tab.id === "compression")
    const panel = tabs.find((tab) => tab.id === "panel")
    const threshold = compression?.rows.find((row) => row.id === "threshold")
    const cacheChart = panel?.rows.find((row) => row.id === "showCacheChart")
    const sidebarNote = panel?.rows.find((row) => row.id === "note-sidebar-legend")
    expect(threshold?.kind !== "header" && threshold?.dimmed).toBe(true)
    expect(cacheChart?.kind !== "header" && cacheChart?.dimmed).toBe(true)
    expect(sidebarNote?.kind !== "header" && sidebarNote?.dimmed).toBe(true)
  })

  it("模型作用域下置顶 contextLimit 并标注继承/覆盖徽章", () => {
    const tabs = buildSettingsTabs({
      settings: {
        ...DEFAULT_SETTINGS,
        models: { "google/gemini-3-pro": { triggerPercent: 85 } },
      },
      copy,
      scope: "google/gemini-3-pro",
      windowTokens: 1_000_000,
      updateSettings: noopUpdate,
    })
    const compression = tabs.find((tab) => tab.id === "compression")
    expect(compression?.rows[0]?.id).toBe("contextLimit")
    const threshold = compression?.rows.find((row) => row.id === "threshold")
    expect(threshold?.kind === "stepper" && threshold.badge).toBe("overridden")
    expect(threshold?.kind === "stepper" && threshold.onReset).toBeTypeOf("function")
    const nudge = compression?.rows.find((row) => row.id === "nudge")
    expect(nudge?.kind === "stepper" && nudge.badge).toBe("inherited")
  })

  it("面板分页包含侧栏与缓存突变 emoji 图例 NoteRow", () => {
    const tabs = buildSettingsTabs({
      settings: DEFAULT_SETTINGS,
      copy,
      scope: GLOBAL_SCOPE,
      windowTokens: 200_000,
      updateSettings: noopUpdate,
    })
    const panel = tabs.find((tab) => tab.id === "panel")
    const notes = panel?.rows.filter((row) => row.kind === "note") ?? []
    expect(notes.map((note) => note.id)).toEqual(["note-sidebar-legend", "note-drops-legend"])
  })
})
