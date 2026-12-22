import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal, Show, type JSX } from "solid-js"

import { en } from "../src/i18n/en.ts"
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts"
import { STATS_KEY } from "../src/shared/stats.ts"
import { DropDetail } from "../src/tui/panel/drops-detail.tsx"
import { ModelPanel } from "../src/tui/panel/model.tsx"
import { Panel } from "../src/tui/panel/panels.tsx"
import { MigrationProgressPanel, RainbowBarView } from "../src/tui/panel/progress-panels.tsx"
import { showUnifiedSelect } from "../src/tui/settings/sub-dialogs.tsx"

function makeTheme(): Context["theme"] {
  return {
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
  } as unknown as Context["theme"]
}

describe("Round 18 TUI regressions (compressed-context)", () => {
  test("CC-R18-E-1: RainbowBarView guards NaN ratio/cells", async () => {
    const app = await testRender(
      () => (
        <RainbowBarView
          title="Compacting"
          badge="1/2"
          ratio={Number.NaN}
          cells={Number.NaN}
          mutedColor="#888888"
          titleColor="#ffffff"
        />
      ),
      { width: 60, height: 10 },
    )
    try {
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).not.toContain("NaN")
      expect(frame).toContain("0%")
      expect(frame).toContain("░")
    } finally {
      app.renderer.destroy()
    }
  })

  test("CC-R18-E-1b: MigrationProgressPanel guards NaN migrated/total", async () => {
    const context = {
      renderer: { width: 60, height: 20 },
      theme: makeTheme(),
      client: { call: async () => undefined, on: () => () => {} },
    } as unknown as Context
    const app = await testRender(
      () => (
        <MigrationProgressPanel
          context={context}
          settings={{ ...DEFAULT_SETTINGS, locale: "en", showBackgroundProgress: true }}
          overrideProgress={() => ({ active: true, migrated: Number.NaN, failed: 0, total: 10 }) as never}
        />
      ),
      { width: 60, height: 10 },
    )
    try {
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).not.toContain("NaN")
    } finally {
      app.renderer.destroy()
    }
  })

  test("CC-R18-E-2: ModelPanel estimateText guards NaN/Infinity lastEstimate", async () => {
    const context = {
      renderer: { width: 80, height: 24 },
      theme: makeTheme(),
      client: {
        call: async () => undefined,
        on: () => () => {},
      },
      ui: {
        router: { current: () => ({ type: "session", sessionID: "s1" }) },
        model: { current: () => ({ providerID: "openai", modelID: "gpt-4o" }) },
      },
      data: {
        on: () => () => {},
        session: {
          get: () => ({
            id: "s1",
            metadata: {
              [STATS_KEY]: {
                system: 10,
                tools: 0,
                tool: 0,
                text: 0,
                recent: 0,
                summaries: 0,
                media: 0,
                estimatedTotal: 10,
                at: 1000,
                lastEstimate: Number.POSITIVE_INFINITY,
                lastReal: 100,
              },
            },
          }),
          message: { list: () => [] },
        },
        location: { model: { list: () => [] } },
      },
    } as unknown as Context

    const app = await testRender(
      () => (
        <ModelPanel
          context={context}
          sessionID="s1"
          settings={{ ...DEFAULT_SETTINGS, locale: "en" }}
        />
      ),
      { width: 80, height: 10 },
    )
    try {
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).not.toContain("Infinity")
      expect(frame).not.toContain("NaN")
    } finally {
      app.renderer.destroy()
    }
  })

  test("CC-R18-E-3: showUnifiedSelect handles NaN renderer.height without NaN layout", async () => {
    const [view, setView] = createSignal<(() => JSX.Element) | undefined>(undefined)
    const context = {
      renderer: { width: 80, height: Number.NaN },
      theme: makeTheme(),
      keymap: { layer: () => () => {} },
      ui: {
        dialog: {
          show: (render: () => JSX.Element) => setView(() => render),
          set: () => {},
          clear: () => setView(undefined),
        },
      },
    } as unknown as Context

    const app = await testRender(
      () => (
        <box width="100%" height="100%">
          <Show when={view()} keyed>{(render) => render()}</Show>
        </box>
      ),
      { width: 80, height: 24 },
    )
    try {
      void showUnifiedSelect(context, {
        title: "Pick",
        options: [{ title: "Alpha", value: "a", detail: "Detail" }],
        locale: "en",
      })
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).toContain("Alpha")
    } finally {
      app.renderer.destroy()
    }
  })

  test("CC-R18-E-6: Panel guards non-finite realUsed and percent", async () => {
    const context = {
      renderer: { width: 80, height: 24 },
      theme: makeTheme(),
      client: {
        call: async () => undefined,
        on: () => () => {},
      },
      data: {
        on: () => () => {},
        session: {
          get: () => ({ id: "s1", location: undefined }),
          message: {
            list: () => [
              {
                type: "assistant",
                model: { providerID: "openai", id: "gpt-4o" },
                tokens: {
                  input: Number.POSITIVE_INFINITY,
                  cache: { read: 0, write: 0 },
                },
              },
            ],
          },
        },
        location: {
          model: {
            list: () => [{ providerID: "openai", id: "gpt-4o", limit: { context: 100_000 } }],
          },
        },
      },
    } as unknown as Context

    const app = await testRender(
      () => (
        <Panel
          context={context}
          sessionID="s1"
          settings={{
            ...DEFAULT_SETTINGS,
            locale: "en",
            models: { "openai/gpt-4o": { contextLimit: 100_000 } },
          }}
          updateSettings={async () => undefined}
        />
      ),
      { width: 80, height: 12 },
    )
    try {
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).not.toContain("Infinity")
      expect(frame).not.toContain("NaN")
    } finally {
      app.renderer.destroy()
    }
  })

  test("CC-R18-E-7: DropDetail guards non-finite dropPp", async () => {
    const app = await testRender(
      () => (
        <DropDetail
          theme={makeTheme()}
          copy={en}
          locale="en"
          drop={{
            messageID: "m1",
            at: 1000,
            prevPrompt: 1000,
            prevHitRate: 90,
            prompt: 1000,
            hitRate: 50,
            dropPp: Number.NaN,
            cause: "unknown",
            kind: "unknown",
          } as never}
          treeOpen={() => false}
          onToggleTree={() => {}}
          onOpenCompare={() => {}}
          onOpenNode={() => {}}
        />
      ),
      { width: 80, height: 15 },
    )
    try {
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).not.toContain("NaN")
    } finally {
      app.renderer.destroy()
    }
  })
})
