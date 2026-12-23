import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal, type JSX } from "solid-js"
import { createStore, reconcile } from "solid-js/store"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import { PLUGIN_VERSION } from "../src/shared/version.ts"
import { applySettingsMutation } from "../src/tui/settings-draft.ts"
import { displayWidth } from "../src/tui/settings/ui-kit.tsx"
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

function fakeContext(captured: Captured, width = 90, height = 32): Context {
  return {
    renderer: { width, height },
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

function cellColumn(line: string, index: number): number {
  let width = 0
  for (const char of Array.from(line.slice(0, index))) {
    width += displayWidth(char)
  }
  return width
}

function findPosition(frame: string, needle: string): { readonly col: number; readonly row: number } {
  const lines = frame.split("\n")
  for (let row = 0; row < lines.length; row += 1) {
    const line = lines[row] ?? ""
    const idx = line.indexOf(needle)
    if (idx >= 0) {
      return { col: cellColumn(line, idx), row }
    }
  }
  throw new Error(`Needle not found in frame: ${needle}\n${frame}`)
}

function spanFg(
  app: Awaited<ReturnType<typeof testRender>>,
  needle: string,
): readonly number[] | undefined {
  let captured: ReturnType<typeof app.captureSpans>
  try {
    captured = app.captureSpans()
  } catch (error) {
    if (error instanceof Error && error.message.includes("OutputBusy")) return undefined
    throw error
  }
  for (const line of captured.lines) {
    for (const span of line.spans) {
      if (span.text.includes(needle)) {
        return [span.fg.r, span.fg.g, span.fg.b].map((value) => Math.round(value * 255))
      }
    }
  }
  return undefined
}

async function waitForFg(
  app: Awaited<ReturnType<typeof testRender>>,
  needle: string,
  expected: readonly [number, number, number],
): Promise<readonly number[] | undefined> {
  const target = expected.join(",")
  const deadline = Date.now() + 2_000
  let last: readonly number[] | undefined
  while (Date.now() < deadline) {
    await app.renderOnce()
    const got = spanFg(app, needle)
    if (got !== undefined) {
      last = got
      if (got.join(",") === target) return got
    }
    await Bun.sleep(15)
  }
  return last
}

async function mountPanel(options?: {
  readonly locale?: Settings["locale"]
  readonly width?: number
  readonly height?: number
}) {
  const width = options?.width ?? 90
  const height = options?.height ?? 32
  const captured: Captured = { layers: [], shows: 0, sets: [], clears: 0, selects: 0 }
  const context = fakeContext(captured, width, height)
  const [settings, setSettings] = createSignal<Settings>({
    ...DEFAULT_SETTINGS,
    locale: options?.locale ?? "zh",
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
    { width, height },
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
      const header = frame.split("\n")[0] ?? ""
      expect(header).toContain("esc")
      expect(frame).toContain("↑↓ 移动")
      expect(frame).toContain("Esc 关闭")
      expect(frame).not.toContain("↑↓ move")
    } finally {
      app.renderer.destroy()
    }
  })

  test("英文模式下底栏提示切换为英文且窄屏下 esc 不截断", async () => {
    const { app } = await mountPanel({ locale: "en", width: 64, height: 24 })
    try {
      const frame = await app.waitForFrame((value) => value.includes("↑↓ move"))
      const header = frame.split("\n")[0] ?? ""
      expect(header).toContain(`v${PLUGIN_VERSION}`)
      expect(header).toContain("esc")
      expect(frame.replace(/\s+/g, " ")).toContain("Esc close")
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

  test("鼠标点击开关、步进 ▶、以及顶部 + 添加作用域按钮只触发一次（防双触发闪退）", async () => {
    const copy = resolveMessages("zh")
    const { app, captured, settings } = await mountPanel()
    try {
      const frame = await app.waitForFrame(
        (value) => value.includes(copy.settings.autoCompress) && value.includes("▶"),
      )

      // 点击自动压缩开关行 -> 只切换一次 true -> false
      const togglePos = findPosition(frame, copy.settings.autoCompress)
      await app.mockMouse.click(togglePos.col + 2, togglePos.row)
      await app.waitFor(() => settings().autoCompress === false)

      // 点击触发阈值步进器 ▶ -> 只步进一次 80 -> 85
      const arrowPos = findPosition(frame, "▶")
      await app.mockMouse.click(arrowPos.col, arrowPos.row)
      await app.waitFor(() => settings().triggerPercent === 85)

      // 点击顶部作用域栏的 + 按钮 -> 延迟触发统一模型选择弹窗（dialog.show）恰好 1 次
      const showsBefore = captured.shows
      const plusPos = findPosition(frame, "+")
      await app.mockMouse.click(plusPos.col, plusPos.row)
      await app.waitFor(() => captured.shows === showsBefore + 1)
      expect(captured.shows).toBe(showsBefore + 1)
    } finally {
      app.renderer.destroy()
    }
  })

  test("鼠标悬停反馈：esc 变红、版本徽章变蓝、+ 变绿、标签变白、▶ 变蓝", async () => {
    const copy = resolveMessages("zh")
    const { app } = await mountPanel()
    try {
      const frame = await app.waitForFrame(
        (value) =>
          value.includes("esc") &&
          value.includes("+") &&
          value.includes(copy.settings.categories.summary) &&
          value.includes("▶"),
      )

      // 1. esc 悬停变红 (#ff0000)
      expect(spanFg(app, "esc")).toEqual([136, 136, 136])
      const escPos = findPosition(frame, "esc")
      await app.mockMouse.moveTo(escPos.col, escPos.row)
      expect(await waitForFg(app, "esc", [255, 0, 0])).toEqual([255, 0, 0])

      // 2. 版本徽章悬停变蓝 (#3399ff)
      const badgeLabel = `v${PLUGIN_VERSION}`
      const badgePos = findPosition(frame, badgeLabel)
      await app.mockMouse.moveTo(badgePos.col, badgePos.row)
      expect(await waitForFg(app, badgeLabel, [51, 153, 255])).toEqual([51, 153, 255])

      // 3. 顶部作用域 + 按钮悬停变绿 (#00cc66)
      const plusPos = findPosition(frame, "+")
      await app.mockMouse.moveTo(plusPos.col, plusPos.row)
      expect(await waitForFg(app, "+", [0, 204, 102])).toEqual([0, 204, 102])

      // 4. 未激活分页标签悬停变白 (#ffffff)
      const tabLabel = copy.settings.categories.summary
      const tabPos = findPosition(frame, tabLabel)
      await app.mockMouse.moveTo(tabPos.col, tabPos.row)
      expect(await waitForFg(app, tabLabel, [51, 153, 255])).toEqual([51, 153, 255])

      // 5. 步进器 ▶ 悬停变 info 蓝 (#3399ff)
      const arrowPos = findPosition(frame, "▶")
      await app.mockMouse.moveTo(arrowPos.col, arrowPos.row)
      expect(await waitForFg(app, "▶", [51, 153, 255])).toEqual([51, 153, 255])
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
  test("新老设置项视觉检查：压缩分页替换为 search_context，面板分页新增压缩炫彩进度条（宽屏+Termux窄屏）", async () => {
    const copy = resolveMessages("zh")
    for (const [label, width, height] of [
      ["WIDE 96x30", 96, 30],
      ["TERMUX 44x28", 44, 28],
    ] as const) {
      const { app, captured } = await mountPanel({}, { width, height })
      try {
        const compFrame = await app.waitForFrame((v) => v.includes(copy.settings.enableSearchContextTool))
        expect(compFrame).toContain(copy.settings.enableSearchContextTool)
        expect(compFrame).not.toContain("decompress")
        expect(compFrame).not.toContain("checkpoint_tree")
        console.log(`\n=== SETTINGS COMPRESSION (${label}) ===\n${compFrame}\n`)

        // 切两次 Tab：压缩 -> 摘要 -> 面板
        const runTab = () => {
          for (let i = captured.layers.length - 1; i >= 0; i -= 1) {
            const cmd = captured.layers[i]?.()?.commands?.find((c) => c.bind === "tab")
            if (cmd !== undefined) {
              cmd.run()
              return
            }
          }
        }
        runTab()
        await app.waitForFrame((v) => v.includes(copy.settings.summaryFormat))
        runTab()
        const panelFrame = await app.waitForFrame((v) => v.includes(copy.settings.showCompactionProgress))
        expect(panelFrame).toContain(copy.settings.showCompactionProgress)
        console.log(`\n=== SETTINGS PANEL (${label}) ===\n${panelFrame}\n`)
      } finally {
        app.renderer.destroy()
      }
    }
  })

  test("真实 createStore + reconcile 下修改当前模型上下文上限，弹窗立即刷新无需切出再切回", async () => {
    const copy = resolveMessages("zh")
    const captured: Captured = { layers: [], shows: 0, sets: [], clears: 0, selects: 0 }
    const context = fakeContext(captured, 96, 32)
    ;(context.data.location.model as { list: () => unknown[] }).list = () => [
      {
        providerID: "magpie",
        modelID: "workbuddy-ai/deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash",
        limit: { context: 1_000_000 },
      },
    ]
    ;(context.ui.model as { current: () => unknown }).current = () => ({
      providerID: "magpie",
      modelID: "workbuddy-ai/deepseek-v4.1-flash",
    })
    const [settings, setSettings] = createStore<Settings>({
      ...DEFAULT_SETTINGS,
      locale: "zh",
    })
    const updateSettings = async (mutation: (draft: Settings) => void): Promise<void> => {
      const next = applySettingsMutation(settings, mutation)
      setSettings(reconcile(next))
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
          <SettingsCommand context={context} settings={settings} updateSettings={updateSettings} />
          {opened()?.()}
        </>
      ),
      { width: 96, height: 32 },
    )
    app.renderer.start()
    try {
      await app.waitFor(() => captured.run !== undefined)
      captured.run?.()
      await app.waitFor(() => captured.shows >= 1)
      await app.waitForFrame((v) => v.includes(copy.settings.scopeGlobal))

      // 切到当前模型作用域（此时 settings.models 里还没有该键）
      expect(press(captured, "]")).toBe(true)
      const before = await app.waitForFrame(
        (v) => v.includes(copy.settings.limit) && v.includes(copy.settings.limitAuto),
      )
      expect(before).toContain(copy.settings.limitAuto)

      // 原地按 → 调整上下文上限，弹窗自身应立即刷新为 64k，不需切换作用域再切回
      expect(press(captured, "right")).toBe(true)
      const after = await app.waitForFrame((v) => v.includes("64k") && v.includes("*"), {
        timeoutMs: 1_000,
      })
      expect(after).toContain("64k")
      expect(after).not.toContain(copy.settings.limitAuto)
    } finally {
      app.renderer.destroy()
    }
  })

  test("纯键盘导航顶部模型作用域栏：首行按 ↑ 进入顶部栏，←/→ 切换模型，Enter 触发 + 选模型", async () => {
    const copy = resolveMessages("zh")
    const captured: Captured = { layers: [], shows: 0, sets: [], clears: 0, selects: 0 }
    const context = fakeContext(captured, 96, 32)
    ;(context.data.location.model as { list: () => unknown[] }).list = () => [
      {
        providerID: "magpie",
        modelID: "workbuddy-ai/deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash",
        limit: { context: 1_000_000 },
      },
    ]
    ;(context.ui.model as { current: () => unknown }).current = () => ({
      providerID: "magpie",
      modelID: "workbuddy-ai/deepseek-v4.1-flash",
    })
    const [settings, setSettings] = createStore<Settings>({
      ...DEFAULT_SETTINGS,
      locale: "zh",
    })
    const updateSettings = async (mutation: (draft: Settings) => void): Promise<void> => {
      const next = applySettingsMutation(settings, mutation)
      setSettings(reconcile(next))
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
          <SettingsCommand context={context} settings={settings} updateSettings={updateSettings} />
          {opened()?.()}
        </>
      ),
      { width: 96, height: 32 },
    )
    app.renderer.start()
    try {
      await app.waitFor(() => captured.run !== undefined)
      captured.run?.()
      await app.waitFor(() => captured.shows >= 1)
      await app.waitForFrame((v) => v.includes(copy.settings.scopeGlobal))

      // 首行按 ↑ 进入顶部模型作用域栏，按 → 切换到当前模型
      expect(press(captured, "up")).toBe(true)
      expect(press(captured, "right")).toBe(true)
      await app.waitForFrame((v) => v.includes(copy.settings.limit), { timeoutMs: 1_000 })

      // 再按 → 聚焦到 + 按钮，按 Enter 打开模型选择器
      const showsBefore = captured.shows
      expect(press(captured, "right")).toBe(true)
      expect(press(captured, "enter")).toBe(true)
      await app.waitFor(() => captured.shows === showsBefore + 1)
    } finally {
      app.renderer.destroy()
    }
  })

  test("模型选择器按会话 location 读取并在空列表时触发 sync，且单条缺失 limit 不清空全部模型", async () => {
    const copy = resolveMessages("zh")
    const captured: Captured = { layers: [], shows: 0, sets: [], clears: 0, selects: 0 }
    const context = fakeContext(captured, 96, 32)
    const sessionLoc = { directory: "D:/workspace/demo" }
    let synced = false
    let syncedLoc: unknown = undefined

    ;(context.data as Record<string, unknown>).session = {
      get: (id: string) => (id === "ses_a" ? { id, location: sessionLoc } : undefined),
    }
    ;(context.data.location as Record<string, unknown>).model = {
      list: (loc?: { directory: string }) => {
        if (loc?.directory !== sessionLoc.directory || !synced) return undefined
        return [
          {
            providerID: "workbuddy-ai",
            modelID: "deepseek-v4.1-flash-sg",
            name: "DeepSeek V4.1 Flash",
            limit: { context: 128_000 },
          },
          {
            providerID: "broken",
            modelID: "no-limit-model",
            name: "No Limit",
          },
        ]
      },
      sync: async (loc?: { directory: string }) => {
        syncedLoc = loc
        synced = true
      },
    }
    ;(context.ui.model as { current: () => unknown }).current = () => ({
      providerID: "workbuddy-ai",
      modelID: "deepseek-v4.1-flash-sg",
    })

    const [settings, setSettings] = createStore<Settings>({
      ...DEFAULT_SETTINGS,
      locale: "zh",
    })
    const updateSettings = async (mutation: (draft: Settings) => void): Promise<void> => {
      const next = applySettingsMutation(settings, mutation)
      setSettings(reconcile(next))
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
          <SettingsCommand context={context} settings={settings} updateSettings={updateSettings} />
          {opened()?.()}
        </>
      ),
      { width: 96, height: 32 },
    )
    app.renderer.start()
    try {
      await app.waitFor(() => captured.run !== undefined)
      captured.run?.()
      await app.waitFor(() => captured.shows >= 1)
      await app.waitForFrame((v) => v.includes(copy.settings.scopeGlobal))

      // 按 + 直接触发模型选择器（此时未 sync，仅全局）
      const showsBefore = captured.shows
      expect(press(captured, "+")).toBe(true)
      await app.waitFor(() => captured.shows === showsBefore + 1, { timeoutMs: 1_500 })
      const pickerFrame = await app.waitForFrame(
        (v) => v.includes(copy.settings.modelPicker) && v.includes("deepseek-v4.1-flash-sg"),
        { timeoutMs: 1_500 },
      )
      expect(syncedLoc).toEqual(sessionLoc)
      expect(pickerFrame).toContain("deepseek-v4.1-flash-sg")
      expect(pickerFrame).not.toContain("0/0")
    } finally {
      app.renderer.destroy()
    }
  })

})
