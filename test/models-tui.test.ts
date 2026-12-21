import { describe, expect, test } from "vitest"

import { resolveMessages } from "../src/i18n/index.ts"
import {
  buildPickerOptions,
  providerCount,
  toEntries,
  windowOf,
  type ModelEntry,
} from "../src/tui/settings/models.ts"

const copy = resolveMessages("zh")

const ENTRIES: readonly ModelEntry[] = [
  { providerID: "google", id: "gemini-3-pro", name: "Gemini 3 Pro", limit: 1_000_000 },
  { providerID: "openrouter", id: "gemini-3-pro", name: "Gemini 3 Pro (OR)", limit: 1_000_000 },
  { providerID: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", limit: 200_000 },
]

describe("模型选择器", () => {
  test("当前模型排第一，已配置的排在未配置之前", () => {
    const options = buildPickerOptions({
      entries: ENTRIES,
      overrides: { "anthropic/claude-sonnet-4-5": { triggerPercent: 70 } },
      currentKey: "google/gemini-3-pro",
      copy,
    })
    expect(options[0]?.value).toEqual({ key: "google/gemini-3-pro" })
    expect(options[1]?.value).toEqual({ key: "anthropic/claude-sonnet-4-5" })
    expect(options[0]?.description).toBe(copy.settings.modelCurrent)
  })

  test("每个模型名都出现「同名模型」项，不再限制提供商数量", () => {
    const options = buildPickerOptions({ entries: ENTRIES, overrides: {}, currentKey: undefined, copy })
    const nameOnly = options.filter((option) => !option.title.includes("]"))
    expect(nameOnly.map((option) => option.value)).toEqual([
      { key: "gemini-3-pro" },
      { key: "claude-sonnet-4-5" },
    ])
    expect(nameOnly[0]?.title).toBe("同名模型 · 2 个提供商")
    expect(nameOnly[1]?.title).toBe("同名模型")
    expect(providerCount(ENTRIES, "gemini-3-pro")).toBe(2)
  })

  test("窗口按 key 解析", () => {
    expect(windowOf(ENTRIES, "anthropic/claude-sonnet-4-5")).toBe(200_000)
    expect(windowOf(ENTRIES, "gemini-3-pro")).toBe(1_000_000)
    expect(windowOf(toEntries(ENTRIES), "google/gemini-3-pro")).toBe(1_000_000)
  })
})

