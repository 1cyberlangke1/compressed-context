import { testRender } from "@opentui/solid"
import type { Context } from "@opencode/plugin/tui/context"
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { RainbowBarView } from "../src/tui/panel/progress-panels.tsx"
import { resolveDialogWidth } from "../src/tui/settings/dialog-shell.tsx"

function fakeContext(width = 80, height = 24): Context {
  return {
    renderer: { width, height },
    theme: {
      text: {
        base: "#ffffff",
        muted: "#888888",
        accent: "#55aaff",
        feedback: {
          success: { base: "#00ff00" },
          warning: { base: "#ffaa00" },
          error: { base: "#ff4444" },
          info: { base: "#55aaff" },
        },
      },
      background: { base: "#111111", raised: { base: "#222222", high: "#333333" } },
      border: { base: "#444444", active: "#55aaff" },
    },
    ui: {
      dialog: {
        show: () => {},
        set: () => {},
        clear: () => {},
      },
      toast: { show: () => {} },
    },
  } as unknown as Context
}

describe("Round 19 TUI regressions (compressed-context)", () => {
  test("CC-R19-B-2: DropsDialog passes reactive body to NodeTextDialog instead of stale click-time snapshot", () => {
    const src = readFileSync(join(process.cwd(), "..", "src", "tui", "panel", "drops-dialog.tsx"), "utf8")
    expect(src).toMatch(/body=\{bodies\(\)\?\.body\s*\?\?\s*active\(\)\?\.bodies\?\.body\}/)
  })

  test("CC-R19-B-3: RainbowBarView does not overflow narrow maxHeaderWidth", async () => {
    const app = await testRender(
      () => (
        <RainbowBarView
          title="Indexing"
          badge="12.3s / 45.0s"
          ratio={0.5}
          cells={12}
          maxHeaderWidth={14}
          titleColor="#ffffff"
          mutedColor="#666666"
        />
      ),
      { width: 14, height: 4 },
    )
    try {
      await app.renderOnce()
      const firstLine = (app.captureCharFrame().split("\n")[0] ?? "").trimEnd()
      expect(firstLine.includes("Inde")).toBe(false)
      expect(firstLine.length).toBeLessThanOrEqual(14)
    } finally {
      app.renderer.destroy()
    }
  })

  test("CC-R19-B-4: resolveDialogWidth respects narrow terminals without overflowing", () => {
    expect(resolveDialogWidth(fakeContext(20, 10))).toBeLessThanOrEqual(18)
    expect(resolveDialogWidth(fakeContext(10, 10))).toBeLessThanOrEqual(8)
    expect(resolveDialogWidth(fakeContext(120, 40))).toBe(84)
  })
})
