import { describe, expect, test } from "bun:test"
import { createStore, reconcile } from "solid-js/store"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import { applySettingsMutation, snapshotSettings } from "../src/tui/settings-draft.ts"
import { buildSettingsTabs } from "../src/tui/settings/tabs.ts"
import type { StepperRow } from "../src/tui/settings/kit-types.ts"

const copy = resolveMessages("zh")

function createHarness(initial?: Partial<Settings>) {
  const sent: Settings[] = []
  const [settings, setSettings] = createStore<Settings>({
    ...DEFAULT_SETTINGS,
    models: {},
    ...initial,
  })
  const updateSettings = async (mutation: (draft: Settings) => void): Promise<void> => {
    const next = applySettingsMutation(snapshotSettings(settings), mutation)
    setSettings(reconcile(next))
    sent.push(next)
  }
  const tabsFor = (scope: string) =>
    buildSettingsTabs({
      settings,
      copy,
      scope,
      windowTokens: 1_000_000,
      updateSettings,
    })
  return { settings, sent, tabsFor }
}

function findStepper(tabs: ReturnType<typeof buildSettingsTabs>, id: string): StepperRow {
  for (const tab of tabs) {
    const row = tab.rows.find((item) => item.id === id)
    if (row !== undefined && row.kind === "stepper") return row
  }
  throw new Error(`stepper row not found: ${id}`)
}

describe("按模型作用域的设置写回路径", () => {
  test("修改精确模型的阈值", async () => {
    const { sent, tabsFor } = createHarness()
    const row = findStepper(tabsFor("google/gemini-3-pro"), "threshold")
    await row.onCommit(85)
    expect(sent.at(-1)?.models["google/gemini-3-pro"]?.triggerPercent).toBe(85)
  })

  test("恢复继承会删掉整个模型键", async () => {
    const { sent, tabsFor } = createHarness({
      models: { "google/gemini-3-pro": { triggerPercent: 85 } },
    })
    const row = findStepper(tabsFor("google/gemini-3-pro"), "threshold")
    expect(row.badge).toBe("overridden")
    expect(row.onReset).toBeDefined()
    await row.onReset?.()
    expect(sent.at(-1)?.models["google/gemini-3-pro"]).toBeUndefined()
  })

  test("同名模型作用域写入不带提供商的键", async () => {
    const { sent, tabsFor } = createHarness()
    const row = findStepper(tabsFor("gemini-3-pro"), "threshold")
    await row.onCommit(90)
    expect(sent.at(-1)?.models["gemini-3-pro"]?.triggerPercent).toBe(90)
  })

  test("精确提供商作用域写到 provider/模型 键", async () => {
    const { sent, tabsFor } = createHarness()
    const row = findStepper(tabsFor("openrouter/gemini-3-pro"), "threshold")
    await row.onCommit(90)
    expect(sent.at(-1)?.models["openrouter/gemini-3-pro"]?.triggerPercent).toBe(90)
  })

  test("模型作用域置顶 contextLimit 支持 auto 与自定义数值解析写回", async () => {
    const { sent, tabsFor } = createHarness()
    const row = findStepper(tabsFor("google/gemini-3-pro"), "contextLimit")
    const parsed = row.parse("256k")
    expect(parsed).toBe(256_000)
    await row.onCommit(parsed!)
    expect(sent.at(-1)?.models["google/gemini-3-pro"]?.contextLimit).toBe(256_000)

    const autoParsed = row.parse("auto")
    expect(autoParsed).toBe(-1)
    await row.onCommit(autoParsed!)
    expect(sent.at(-1)?.models["google/gemini-3-pro"]?.contextLimit).toBe("auto")
  })

  test("模型作用域下修改全部摘要上限走模型覆盖", async () => {
    const { sent, tabsFor } = createHarness()
    const row = findStepper(tabsFor("google/gemini-3-pro"), "totalPercent")
    const parsed = row.parse("15%")
    expect(parsed).toBe(15)
    await row.onCommit(parsed!)
    expect(sent.at(-1)?.models["google/gemini-3-pro"]?.summaryTotalPercent).toBe(15)
  })
})
