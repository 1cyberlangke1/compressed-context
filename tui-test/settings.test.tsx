import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal, type JSX } from "solid-js"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import { PLUGIN_VERSION } from "../src/shared/version.ts"
import { SettingsCommand } from "../src/tui/settings.tsx"

interface LayerSpec {
  readonly enabled?: boolean
  readonly priority?: number
  readonly commands?: readonly { readonly bind?: string; readonly run: () => void }[]
}

interface Captured {
  run?: () => void
  readonly layers: (() => LayerSpec)[]
  dialogView?: () => JSX.Element
  shows: number
  sets: unknown[]
  clears: number
  selects: number
}

function fakeContext(captured: Captured): Context {
  return {
    renderer: { width: 90, height: 32 },
    theme: {
      text: {
        base: "#ffffff",
        muted: "#888888",
        formfield: { base: "#ffffff" },
        feedback: {
          warning: { base: "#ffcc00" },
          error: { base: "#ff0000" },
          success: { base: "#00cc66" },
          info: { base: "#3399ff" },
        },
      },
      background: {
        base: "#111111",
        raised: { high: "#222222" },
      },
    },
    keymap: {
      layer: (factory: () => LayerSpec) => {
        captured.layers.push(factory)
        const first = factory().commands?.[0]?.run
        if (captured.run === undefined && first !== undefined) captured.run = first
        return () => {}
      },
    },
    ui: {
      dialog: {
        select: () => {
          captured.selects += 1
          return Promise.resolve(undefined)
        },
        show: (view: () => JSX.Element) => {
          captured.shows += 1
          captured.dialogView = view
        },
        set: (opts: unknown) => {
          captured.sets.push(opts)
        },
        clear: () => {
          captured.clears += 1
        },
      },
      router: { current: () => ({ type: "session", sessionID: "ses_a" }) },
      model: { current: () => ({ providerID: "google", modelID: "gemini-3-pro" }) },
    },
    data: {
      location: {
        model: { list: () => [] },
      },
    },
    client: {
      rpc: () => ({
        settingsGet: () => Promise.resolve({ resolvedWindow: 200_000 }),
        settingsSet: () => Promise.resolve({ ok: true }),
      }),
    },
  } as unknown as Context
}

function press(captured: Captured, bind: string): boolean {
  const active = captured.layers
    .map((factory) => factory())
    .filter((layer) => layer.enabled !== false)
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
  for (const layer of active) {
    const cmd = layer.commands?.find((item) => item.bind === bind)
    if (cmd !== undefined) {
      cmd.run()
      return true
    }
  }
  return false
}

async function mountPanel() {
  const captured: Captured = { layers: [], shows: 0, sets: [], clears: 0, selects: 0 }
  const context = fakeContext(captured)
  const [settings, setSettings] = createSignal<Settings>({
    ...DEFAULT_SETTINGS,
    locale: "zh",
  })
  const updateSettings = async (mutation: (draft: Settings) => void): Promise<void> => {
    setSettings((previous) => {
      const draft = { ...previous }
      mutation(draft)
      return draft
    })
  }
  const [opened, setOpened] = createSignal<(() => JSX.Element) | undefined>(undefined)
  const origShow = context.ui.dialog.show
  context.ui.dialog.show = (view: () => JSX.Element) => {
    origShow(view)
    setOpened(() => view)
  }

  const app = await testRender(
    () => (
      <>
        <SettingsCommand context={context} settings={settings()} updateSettings={updateSettings} />
        {opened()?.()}
      </>
    ),
    { width: 90, height: 32 },
  )
  app.renderer.start()
  await app.waitFor(() => captured.run !== undefined)
  captured.run?.()
  await app.waitFor(() => captured.shows >= 1)
  return { app, captured, settings }
}

describe("SettingsCommand 单窗设置面板", () => {
  test("打开单窗大弹窗并渲染三大功能域分页与版本徽章，不调用 dialog.select", async () => {
    const copy = resolveMessages("zh")
    const { app, captured } = await mountPanel()
    try {
      expect(captured.selects).toBe(0)
      expect(captured.shows).toBe(1)
      expect(captured.sets[0]).toEqual({ size: "large", centered: true })
      const frame = await app.waitForFrame(
        (value) =>
          value.includes(copy.settings.categories.compression) &&
          value.includes(copy.settings.categories.summary) &&
          value.includes(copy.settings.categories.panel) &&
          value.includes(`v${PLUGIN_VERSION}`),
      )
      expect(frame).toContain(copy.settings.scopeGlobal)
    } finally {
      app.renderer.destroy()
    }
  })

  test("Space 原地切换开关且不重开弹窗；→ 原地步进触发阈值", async () => {
    const { app, captured, settings } = await mountPanel()
    try {
      expect(settings().autoCompress).toBe(true)
      expect(press(captured, "space")).toBe(true)
      await app.waitFor(() => settings().autoCompress === false)
      expect(captured.shows).toBe(1)

      // 下一行是触发阈值（默认 80），按 → 步进 +5 → 85
      expect(press(captured, "down")).toBe(true)
      expect(press(captured, "right")).toBe(true)
      await app.waitFor(() => settings().triggerPercent === 85)
      expect(captured.shows).toBe(1)
    } finally {
      app.renderer.destroy()
    }
  })

  test("Tab 切到摘要分页与面板分页，面板分页展示侧栏与缓存突变 emoji 图例", async () => {
    const copy = resolveMessages("zh")
    const { app, captured, settings } = await mountPanel()
    try {
      // Tab 1 -> 摘要
      expect(press(captured, "tab")).toBe(true)
      await app.waitForFrame((value) => value.includes(copy.settings.summaryFormat))

      // Tab 2 -> 面板与缓存
      expect(press(captured, "tab")).toBe(true)
      const panelFrame = await app.waitForFrame(
        (value) =>
          value.includes(copy.settings.show) &&
          value.includes(copy.modelPanel.icons.window) &&
          value.includes(copy.drops.causeIcon.system),
      )
      expect(panelFrame).toContain(copy.settings.language)

      // 切回摘要把 summaryFormat 从 markdown 切到 babel
      expect(press(captured, "shift+tab")).toBe(true)
      expect(press(captured, "down")).toBe(true)
      expect(press(captured, "down")).toBe(true)
      expect(press(captured, "right")).toBe(true)
      await app.waitFor(() => settings().summaryFormat === "babel")
    } finally {
      app.renderer.destroy()
    }
  })

  test("按 Esc 关闭设置弹窗", async () => {
    const { app, captured } = await mountPanel()
    try {
      expect(press(captured, "escape")).toBe(true)
      expect(captured.clears).toBe(1)
    } finally {
      app.renderer.destroy()
    }
  })
})
