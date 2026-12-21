import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal, Show, type JSX } from "solid-js"

import { DEFAULT_SETTINGS } from "../src/shared/settings.ts"
import { SettingsCommand } from "../src/tui/settings.tsx"

describe("round-10 TUI regressions (compressed-context)", () => {
  test("CC-3: model scope picker preserves option.footer so name-only rows display model IDs and metadata", async () => {
    const [dialogView, setDialogView] = createSignal<(() => JSX.Element) | undefined>(undefined)
    let openCommand: (() => void) | undefined
    const layers: (() => {
      readonly enabled?: boolean
      readonly priority?: number
      readonly commands?: readonly { readonly bind?: string; readonly run: () => void }[]
    })[] = []

    const context = {
      renderer: { width: 100, height: 28 },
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
        layer: (factory: () => {
          readonly enabled?: boolean
          readonly priority?: number
          readonly commands?: readonly { readonly bind?: string; readonly run: () => void }[]
        }) => {
          layers.push(factory)
          const first = factory().commands?.[0]?.run
          if (openCommand === undefined && first !== undefined) openCommand = first
          return () => {}
        },
      },
      ui: {
        router: { current: () => ({ type: "session", sessionID: "ses_r10" }) },
        model: { current: () => ({ providerID: "anthropic", modelID: "claude-sonnet-4" }) },
        dialog: {
          show: (render: () => JSX.Element) => setDialogView(() => render),
          set: () => {},
          clear: () => setDialogView(undefined),
        },
        toast: { show: () => {} },
      },
      data: {
        location: {
          model: {
            list: () => [
              {
                providerID: "anthropic",
                modelID: "claude-sonnet-4",
                name: "Claude Sonnet 4",
                limit: { context: 200_000, output: 4096 },
              },
              {
                providerID: "openai",
                modelID: "gpt-4.1",
                name: "GPT-4.1",
                limit: { context: 1_000_000, output: 4096 },
              },
            ],
          },
        },
      },
    } as unknown as Context

    const app = await testRender(
      () => (
        <box width="100%" height="100%">
          <SettingsCommand
            context={context}
            settings={{
              ...DEFAULT_SETTINGS,
              locale: "en",
              models: { "anthropic/claude-sonnet-4": { triggerPercent: 75 } },
            }}
            onSave={async () => {}}
          />
          <Show when={dialogView()} keyed>{(render) => render()}</Show>
        </box>
      ),
      { width: 100, height: 28 },
    )
    try {
      await app.renderOnce()
      expect(openCommand).toBeDefined()
      openCommand?.()
      await app.renderOnce()

      const settingsFrame = app.captureCharFrame()
      const lines = settingsFrame.split("\n")
      const plusRow = lines.findIndex((line) => line.includes("+"))
      expect(plusRow).toBeGreaterThanOrEqual(0)
      const plusCol = (lines[plusRow] ?? "").indexOf("+")
      await app.mockMouse.click(plusCol, plusRow)
      await new Promise((r) => setTimeout(r, 30))
      await app.renderOnce()

      const frame = app.captureCharFrame()
      // 精确行应保留模型名 / 上下文 / configured，同名行应保留模型 ID（claude-sonnet-4 / gpt-4.1）
      expect(frame).toContain("Claude Sonnet 4")
      expect(frame).toContain("GPT-4.1")
      expect(frame).toContain("Same name")
      expect(frame).toContain("200k")
    } finally {
      app.renderer.destroy()
    }
  })
})
