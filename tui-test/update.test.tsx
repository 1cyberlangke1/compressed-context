import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type {
  Context,
  DialogAlertOptions,
  DialogConfirmOptions,
} from "@opencode/plugin/tui/context"
import { RGBA } from "@opentui/core"
import { createSignal, type JSX } from "solid-js"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import { PLUGIN_VERSION } from "../src/shared/version.ts"
import {
  updateCommandLine,
  type UpdateCheckResult,
  type UpdateProgress,
  type UpdateStartResult,
} from "../src/shared/update.ts"
import { SettingsCommand } from "../src/tui/settings.tsx"
import type { UpdateDeps } from "../src/tui/update-menu.tsx"

interface LayerSpec {
  readonly enabled?: boolean
  readonly priority?: number
  readonly commands?: readonly { readonly bind?: string; readonly run: () => void }[]
}

type ToastCall = {
  readonly title?: string
  readonly message: string
  readonly variant?: string
  readonly duration?: number
}

type Captured = {
  run?: () => void
  readonly layers: (() => LayerSpec)[]
  readonly confirmAnswers: (boolean | undefined)[]
  readonly confirms: DialogConfirmOptions[]
  readonly alerts: DialogAlertOptions[]
  readonly toasts: ToastCall[]
  shows: number
  clears: number
}

const COLORS = {
  warning: RGBA.fromInts(255, 193, 7, 255),
  error: RGBA.fromInts(255, 0, 0, 255),
  success: RGBA.fromInts(0, 204, 102, 255),
  info: RGBA.fromInts(51, 153, 255, 255),
}

function fakeContext(
  captured: Captured,
  onShow: (view: () => JSX.Element) => void,
): Context {
  return {
    renderer: { width: 90, height: 30 },
    keymap: {
      layer: (factory: () => LayerSpec) => {
        captured.layers.push(factory)
        const first = factory().commands?.[0]?.run
        if (captured.run === undefined && first !== undefined) captured.run = first
        return () => {}
      },
    },
    theme: {
      text: {
        base: COLORS.warning,
        muted: COLORS.error,
        formfield: { base: COLORS.warning },
        feedback: {
          warning: { base: COLORS.warning },
          error: { base: COLORS.error },
          success: { base: COLORS.success },
          info: { base: COLORS.info },
        },
      },
      background: {
        base: RGBA.fromInts(17, 17, 17, 255),
        raised: { high: RGBA.fromInts(34, 34, 34, 255) },
      },
    },
    ui: {
      dialog: {
        alert: (options: DialogAlertOptions) => {
          captured.alerts.push(options)
          return Promise.resolve()
        },
        confirm: (options: DialogConfirmOptions) => {
          captured.confirms.push(options)
          return Promise.resolve(captured.confirmAnswers.shift())
        },
        select: () => Promise.resolve(undefined),
        show: (view: () => JSX.Element) => {
          captured.shows += 1
          onShow(view)
        },
        set: () => {},
        clear: () => {
          captured.clears += 1
        },
      },
      toast: {
        show: (call: ToastCall) => {
          captured.toasts.push(call)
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

async function mount(options: {
  readonly confirmAnswers?: (boolean | undefined)[]
  readonly locale: "zh" | "en"
  readonly deps: UpdateDeps
}) {
  const captured: Captured = {
    layers: [],
    confirmAnswers: [...(options.confirmAnswers ?? [])],
    confirms: [],
    alerts: [],
    toasts: [],
    shows: 0,
    clears: 0,
  }
  const [opened, setOpened] = createSignal<(() => JSX.Element) | undefined>(undefined)
  const context = fakeContext(captured, (view) => setOpened(() => view))
  const [settings, setSettings] = createSignal<Settings>({
    ...DEFAULT_SETTINGS,
    locale: options.locale,
  })
  const updateSettings = async (mutation: (draft: Settings) => void): Promise<void> => {
    setSettings((previous) => {
      const draft = { ...previous }
      mutation(draft)
      return draft
    })
  }
  const app = await testRender(
    () => (
      <>
        <SettingsCommand
          context={context}
          settings={settings()}
          updateSettings={updateSettings}
          updateDeps={options.deps}
        />
        {opened()?.()}
      </>
    ),
    { width: 90, height: 30 },
  )
  app.renderer.start()
  await app.waitFor(() => captured.run !== undefined)
  captured.run?.()
  await app.waitFor(() => captured.shows >= 1)
  return { app, captured }
}

function depsFor(
  check: UpdateCheckResult | (() => Promise<UpdateCheckResult>),
  run: UpdateDeps["run"] = () => Promise.resolve({ ok: true, command: updateCommandLine() }),
): UpdateDeps {
  return {
    check: typeof check === "function" ? check : () => Promise.resolve(check),
    run,
  }
}

const NEW_VERSION: UpdateCheckResult = {
  kind: "update-available",
  currentVersion: PLUGIN_VERSION,
  latestVersion: "9.9.9",
}

describe("更新入口（顶栏版本徽章）", () => {
  test("设置面板顶栏直接显示当前版本徽章", async () => {
    const { app } = await mount({
      locale: "zh",
      deps: depsFor(NEW_VERSION),
    })
    try {
      const frame = await app.waitForFrame((value) => value.includes(`v${PLUGIN_VERSION}`))
      expect(frame).toContain(`v${PLUGIN_VERSION}`)
    } finally {
      app.renderer.destroy()
    }
  })

  test("发现新版后确认框显示版本，取消后顶栏徽章更新为 ↑ v9.9.9", async () => {
    const copy = resolveMessages("en")
    let starts = 0
    const { app, captured } = await mount({
      locale: "en",
      deps: depsFor(NEW_VERSION, () => {
        starts += 1
        return Promise.resolve({ ok: true, command: updateCommandLine() })
      }),
    })
    try {
      expect(press(captured, "u")).toBe(true)
      const confirmFrame = await app.waitForFrame((value) =>
        value.includes(copy.update.confirm(PLUGIN_VERSION, "9.9.9")),
      )
      expect(confirmFrame).toContain(copy.update.updateNow)
      expect(confirmFrame).toContain(copy.update.cancel)
      expect(press(captured, "escape")).toBe(true)
      expect(starts).toBe(0)
      const frame = await app.waitForFrame((value) => value.includes("↑ v9.9.9"))
      expect(frame).toContain("↑ v9.9.9")
    } finally {
      app.renderer.destroy()
    }
  })

  test("确认后原地显示进度，成功时关闭进度框并发成功 toast", async () => {
    const copy = resolveMessages("zh")
    let report: UpdateProgress | undefined
    let finish: ((result: UpdateStartResult) => void) | undefined
    let started: (() => void) | undefined
    const runStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    const { app, captured } = await mount({
      locale: "zh",
      deps: depsFor(
        NEW_VERSION,
        (onProgress) =>
          new Promise((resolve) => {
            report = onProgress
            finish = resolve
            started?.()
          }),
      ),
    })
    try {
      expect(press(captured, "u")).toBe(true)
      await app.waitForFrame((value) =>
        value.includes(copy.update.confirm(PLUGIN_VERSION, "9.9.9")),
      )
      expect(press(captured, "left")).toBe(true)
      expect(press(captured, "enter")).toBe(true)
      await runStarted

      expect(captured.shows).toBeGreaterThanOrEqual(3)
      report?.("Downloading compressed-context")
      finish?.({ ok: true, command: updateCommandLine() })
      await app.waitFor(() => captured.toasts.length >= 1 && captured.clears >= 1)

      expect(captured.toasts[0]).toMatchObject({
        title: copy.update.title,
        message: copy.update.succeeded,
        variant: "success",
      })
      expect(captured.toasts[0]?.duration).toBeGreaterThan(5_000)
      expect(captured.alerts).toHaveLength(0)
    } finally {
      app.renderer.destroy()
    }
  })

  test("更新失败时关闭进度框并以 error toast 给出可执行命令", async () => {
    const copy = resolveMessages("en")
    const { app, captured } = await mount({
      locale: "en",
      deps: depsFor(NEW_VERSION, async (onProgress) => {
        onProgress("npm exited with code 1")
        return { ok: false, command: updateCommandLine() }
      }),
    })
    try {
      expect(press(captured, "u")).toBe(true)
      await app.waitForFrame((value) =>
        value.includes(copy.update.confirm(PLUGIN_VERSION, "9.9.9")),
      )
      expect(press(captured, "left")).toBe(true)
      expect(press(captured, "enter")).toBe(true)
      await app.waitFor(() => captured.toasts.length >= 1 && captured.clears >= 1)

      expect(captured.toasts[0]).toMatchObject({
        title: copy.update.title,
        message: `${copy.update.runFailed} ${updateCommandLine()}`,
        variant: "error",
      })
      expect(captured.alerts).toHaveLength(0)
    } finally {
      app.renderer.destroy()
    }
  })

  test("已是最新版本时直接 alert，不弹确认也不运行更新", async () => {
    const copy = resolveMessages("en")
    let starts = 0
    const { app, captured } = await mount({
      locale: "en",
      deps: depsFor(
        {
          kind: "up-to-date",
          currentVersion: PLUGIN_VERSION,
          latestVersion: PLUGIN_VERSION,
        },
        () => {
          starts += 1
          return Promise.resolve({ ok: true, command: updateCommandLine() })
        },
      ),
    })
    try {
      expect(press(captured, "u")).toBe(true)
      const frame = await app.waitForFrame((value) => value.includes(copy.update.upToDate))
      expect(frame).toContain(copy.update.title)
      expect(captured.confirms).toHaveLength(0)
      expect(starts).toBe(0)
    } finally {
      app.renderer.destroy()
    }
  })

  test("检查失败时兜底为 alert 且顶栏显示失败标记", async () => {
    const copy = resolveMessages("zh")
    const { app, captured } = await mount({
      locale: "zh",
      deps: depsFor(() => Promise.reject(new Error("network down"))),
    })
    try {
      expect(press(captured, "u")).toBe(true)
      const alertFrame = await app.waitForFrame((value) => value.includes(copy.update.failed))
      expect(alertFrame).toContain(copy.update.title)
      expect(press(captured, "enter")).toBe(true)
      const frame = await app.waitForFrame((value) => value.includes(`v${PLUGIN_VERSION} !`))
      expect(frame).toContain(`v${PLUGIN_VERSION} !`)
    } finally {
      app.renderer.destroy()
    }
  })
})
