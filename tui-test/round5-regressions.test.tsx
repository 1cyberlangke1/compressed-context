import { describe, expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { createRoot, createSignal } from "solid-js"

import { usePanelData } from "../src/tui/panel/data-scoped.ts"
import { DropCompare } from "../src/tui/panel/drops-compare.tsx"
import { DEFAULT_SETTINGS, normalizeSettings } from "../src/shared/settings.ts"
import { resolveMessages } from "../src/i18n/index.ts"
import { fakeTheme } from "./helpers.ts"

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe("Round-5 TUI regressions (RED -> GREEN)", () => {
  test("P1 #7 maybePromptNativeCompaction source clears dialog when picked !== undefined", async () => {
    const source = await Bun.file("../src/tui/native-compaction-dialog.ts").text()
    expect(source).toContain("if (picked !== undefined)")
    expect(source).toContain("dialog.clear()")
  })

  test("P1 #8 data-scoped ignores stale out-of-order cachedRequest resolutions", async () => {
    const req1 = deferred<{ stats: { total: number } }>()
    const req2 = deferred<{ stats: { total: number } }>()
    let callNum = 0
    let onUsage: ((event: { data: { sessionID: string } }) => void) | undefined

    const context = {
      location: { directory: "/tmp/r5" },
      client: {
        rpc: () => ({
          statsGet: () => {
            callNum += 1
            return callNum === 1 ? req1.promise : req2.promise
          },
        }),
        session: {
          get: async () => ({ metadata: {} }),
        },
      },
      data: {
        on: (event: string, fn: (e: { data: { sessionID: string } }) => void) => {
          if (event === "session.usage.updated") onUsage = fn
          return () => undefined
        },
      },
    } as never

    let cleanup: (() => void) | undefined
    const result = createRoot((dispose) => {
      cleanup = dispose
      const [settings] = createSignal(normalizeSettings({ ...DEFAULT_SETTINGS }))
      return usePanelData({ context, sessionID: "ses-race", settings, scope: "context" })
    })

    // Trigger refresh explicitly via session.usage.updated
    await new Promise((r) => setTimeout(r, 15))
    expect(callNum).toBe(1)

    onUsage?.({ data: { sessionID: "ses-race" } })
    await new Promise((r) => setTimeout(r, 15))
    expect(callNum).toBe(2)

    // Newer request resolves FIRST with 200
    req2.resolve({ stats: { total: 200 } })
    await new Promise((r) => setTimeout(r, 15))
    expect((result.stats() as { total?: number } | undefined)?.total).toBe(200)

    // Older request resolves SECOND with 100 — MUST NOT overwrite 200
    req1.resolve({ stats: { total: 100 } })
    await new Promise((r) => setTimeout(r, 15))
    expect((result.stats() as { total?: number } | undefined)?.total).toBe(200)
    cleanup?.()
  })

  test("P1 #9 DropCompare does not overflow narrow 48-col terminal", async () => {
    const context = {
      theme: fakeTheme(),
      renderer: { width: 48, height: 24 },
      keymap: { layer: () => () => undefined },
    } as never
    const copy = resolveMessages("en")
    const drop = {
      messageID: "m2",
      at: 1000,
      prevMessageID: "m1",
      prompt: 100,
      hit: 10,
      hitRate: 10,
      prevPrompt: 90,
      prevHit: 80,
      prevHitRate: 88.89,
      dropPp: 78.89,
      cause: "history" as const,
      kind: "primary" as const,
    }
    const bodies = {
      previousBody: JSON.stringify({ a: "left-side-content-long-line" }),
      body: JSON.stringify({ a: "right-side-content-long-line" }),
    }
    const view = await testRender(
      () => <DropCompare context={context} drop={drop} bodies={bodies} copy={copy} onBack={() => undefined} />,
      { width: 48, height: 24 },
    )
    await view.renderOnce()
    const frame = view.captureCharFrame()
    const lines = frame.split("\n")
    expect(lines.length).toBeGreaterThan(0)
    for (const line of lines) {
      expect(Bun.stringWidth(line)).toBeLessThanOrEqual(48)
    }
    expect(lines[0]).toContain("esc")
    const dividerLine = lines.find((line) => line.includes("│"))
    expect(dividerLine).toBeDefined()
    view.renderer.destroy()
  })
})
