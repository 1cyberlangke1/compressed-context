import { testRender } from "@opentui/solid"
import type { Context } from "@opencode/plugin/tui/context"
import { describe, expect, test } from "bun:test"
import { Show, createSignal } from "solid-js"

import type { ProgressGroupPayload } from "../src/shared/progress-group.ts"
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts"
import { xAxisLabels } from "../src/tui/chart/cache-chart.ts"
import { Panel } from "../src/tui/panel/panels.tsx"
import { GroupedProgressPanel } from "../src/tui/panel/progress-panels.tsx"
import { heightColor } from "../src/tui/panel/summaries.tsx"
import { showUnifiedConfirm } from "../src/tui/settings/sub-dialogs.tsx"
import { fakeTheme } from "./helpers.ts"

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10))

describe("round20 regressions: TUI safety & rendering", () => {
  test("CC-R20-7: Panel 在 assistant.tokens.cache 缺失时不抛出 TypeError", async () => {
    const ctx = {
      theme: fakeTheme(),
      renderer: { width: 80, height: 24 },
      client: {
        session: { get: async () => ({ metadata: {} }) },
        rpc: () => ({
          statsGet: async () => ({ stats: undefined }),
          cacheHistoryGet: async () => ({ samples: [], drops: [] }),
          blocksGet: async () => ({ blocks: [] }),
          events: { on: () => () => undefined },
        }),
      },
      data: {
        on: () => () => undefined,
        session: {
          get: () => ({ id: "s1", location: { directory: "/tmp" } }),
          message: {
            list: () => [
              {
                type: "assistant",
                model: { providerID: "openai", id: "gpt-4o" },
                tokens: { input: 100 },
              },
            ],
          },
        },
        location: { model: { list: () => [] } },
      },
    } as unknown as Context

    let caught: unknown
    try {
      const setup = await testRender(
        () => (
          <Panel
            context={ctx}
            sessionID="s1"
            settings={{ ...DEFAULT_SETTINGS }}
            updateSettings={async () => undefined}
          />
        ),
        { width: 80, height: 24 },
      )
      await setup.renderOnce()
      await tick()
      setup.renderer.destroy()
    } catch (error) {
      caught = error
    }
    expect(caught).toBeUndefined()
  })

  test("CC-R20-8: GroupedProgressPanel 切换会话后保留全局进度条的 latestOrder，防止旧事件倒退", async () => {
    let listener: ((event: { data: ProgressGroupPayload }) => void) | undefined
    const [sessionID, setSessionID] = createSignal("s1")
    const ctx = {
      theme: fakeTheme(),
      renderer: { width: 80, height: 24 },
      client: {
        rpc: () => ({
          groupProgressGet: async () => ({ items: [] }),
          events: {
            on: (name: string, fn: (event: { data: ProgressGroupPayload }) => void) => {
              if (name === "groupProgress") listener = fn
              return () => {
                if (listener === fn) listener = undefined
              }
            },
          },
        }),
      },
    } as unknown as Context

    const setup = await testRender(
      () => (
        <GroupedProgressPanel
          context={ctx}
          sessionID={sessionID()}
          settings={{ ...DEFAULT_SETTINGS, locale: "en", showBackgroundProgress: true }}
        />
      ),
      { width: 80, height: 24 },
    )
    await setup.renderOnce()
    await tick()

    listener?.({
      data: {
        id: "model-dl",
        group: "model",
        label: "bge-small",
        badge: "80%",
        ratio: 0.8,
        active: true,
        seq: 5,
        updatedAt: 5000,
      },
    })
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain("80%")

    setSessionID("s2")
    await setup.renderOnce()
    await tick()

    listener?.({
      data: {
        id: "model-dl",
        group: "model",
        label: "bge-small",
        badge: "20%",
        ratio: 0.2,
        active: true,
        seq: 2,
        updatedAt: 2000,
      },
    })
    await setup.renderOnce()
    const frame = setup.captureCharFrame()
    setup.renderer.destroy()
    expect(frame).toContain("80%")
  })

  test("CC-R20-9: showUnifiedConfirm 被外部卸载时 resolve false 而非 undefined", async () => {
    const [dialogFn, setDialogFn] = createSignal<(() => unknown) | undefined>(undefined)
    const ctx = {
      theme: fakeTheme(),
      renderer: { width: 80, height: 24 },
      keymap: { layer: () => () => undefined },
      ui: {
        dialog: {
          set: () => undefined,
          clear: () => undefined,
          show: (render: () => unknown) => {
            setDialogFn(() => render)
          },
        },
      },
    } as unknown as Context

    const setup = await testRender(
      () => <Show when={dialogFn()}>{(fn) => fn() as never}</Show>,
      { width: 80, height: 24 },
    )
    await setup.renderOnce()

    const promise = showUnifiedConfirm(ctx, {
      title: "Confirm",
      message: "Proceed?",
      locale: "en",
    })
    await setup.renderOnce()
    setDialogFn(undefined)
    await setup.renderOnce()
    const result = await promise
    setup.renderer.destroy()
    expect(result).toBe(false)
  })

  test("CC-R20-10: heightColor 遇到 NaN 树高时回退为 info 颜色而非纯黑", () => {
    const info = { r: 0.2, g: 0.6, b: 0.9, a: 1 }
    const theme = {
      text: {
        feedback: {
          info: { base: info },
        },
      },
    } as unknown as Parameters<typeof heightColor>[2]
    const c1 = heightColor(Number.NaN, 5, theme)
    const c2 = heightColor(2, Number.NaN, theme)
    expect(c1.r).toBeCloseTo(info.r, 2)
    expect(c1.g).toBeCloseTo(info.g, 2)
    expect(c1.b).toBeCloseTo(info.b, 2)
    expect(c2.r).toBeCloseTo(info.r, 2)
  })

  test("CC-R20-11: xAxisLabels 在极窄宽度（columns < label.length）时不截断首位数字", () => {
    const out = xAxisLabels(10, 1)
    expect(out).not.toBe("0")
    expect(out).toBe("1")
  })
})
