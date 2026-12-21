import { describe, expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"

import { usePanelData } from "../src/tui/panel/data-scoped.ts"
import { DEFAULT_SETTINGS, normalizeSettings } from "../src/shared/settings.ts"

describe("round-6 TUI regressions", () => {
  test("P1 #2 refreshBlocks invalidates blocksCache so edits within 750ms fetch fresh blocks", async () => {
    let calls = 0
    const context = {
      location: { directory: "/tmp/r6" },
      client: {
        rpc: () => ({
          blocksGet: async () => {
            calls += 1
            return {
              blocks: [{ id: `b${calls}`, order: 1, tier: 1, text: `v${calls}`, tokens: 10, sourceIds: [] }],
            }
          },
        }),
        session: {
          get: async () => ({ metadata: {} }),
        },
      },
      data: {
        on: () => () => undefined,
      },
    } as never

    let cleanup: (() => void) | undefined
    const data = createRoot((dispose) => {
      cleanup = dispose
      const [settings] = createSignal(normalizeSettings({ ...DEFAULT_SETTINGS, showSummaries: true }))
      return usePanelData({
        context,
        settings,
        sessionID: "r6-blocks-session",
        scope: "summaries",
      })
    })

    await new Promise((r) => setTimeout(r, 20))
    expect(calls).toBe(1)
    expect(data.blocks()[0]?.id).toBe("b1")

    // Immediately call refreshBlocks within the 750ms TTL window.
    await data.refreshBlocks()
    expect(calls).toBe(2)
    expect(data.blocks()[0]?.id).toBe("b2")
    cleanup?.()
  })
})
