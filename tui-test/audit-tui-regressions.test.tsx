import { describe, expect, it } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"

import { createSettingsController } from "../src/tui/settings-controller.ts"
import { getSidebarHub, registerSidebarItem } from "../src/tui/sidebar-hub.tsx"
import type { ContextRpcClient } from "../src/shared/rpc.ts"
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts"

describe("TUI audit regressions (RED -> GREEN)", () => {
  it("concurrent updateSettings failure does not roll back a newer write", async () => {
    let releaseFirst!: () => void
    let releaseSecond!: () => void
    let callIdx = 0
    const rpc = {
      settingsGet: async () => ({ ...DEFAULT_SETTINGS }),
      settingsSet: async () => {
        callIdx += 1
        if (callIdx === 1) {
          await new Promise<void>((r) => { releaseFirst = r })
          return { ok: false, error: "first failed" }
        }
        await new Promise<void>((r) => { releaseSecond = r })
        return { ok: true }
      },
      events: {
        on: () => () => undefined,
      },
    } as unknown as ContextRpcClient

    const toasts: string[] = []
    const context = {
      ui: {
        toast: {
          show: (opts: { message: string }) => { toasts.push(opts.message) },
        },
      },
    } as unknown as Context

    const controller = await createSettingsController({
      context,
      rpc,
      layers: [],
      callOptions: () => ({}),
      retryDelaysMs: [],
    })

    const p1 = controller.updateSettings((s) => { s.enabled = false })
    const p2 = controller.updateSettings((s) => { s.showSummaries = !DEFAULT_SETTINGS.showSummaries })

    // Wait a microtask for p1 to enter settingsSet, then release p1 (fails) and p2 (succeeds).
    await Promise.resolve()
    releaseFirst()
    await p1
    await Promise.resolve()
    if (releaseSecond) releaseSecond()
    await p2

    expect(controller.settings.showSummaries).toBe(!DEFAULT_SETTINGS.showSummaries)
    controller.dispose()
  })

  it("re-registering sidebar item with same id does not let old dispose delete new entry", () => {
    const context = {
      slots: {
        register: () => () => undefined,
      },
    } as unknown as Context

    const id = "audit-same-id-test"
    const dispose1 = registerSidebarItem(context, { id, priority: 10, render: () => null })
    const dispose2 = registerSidebarItem(context, { id, priority: 10, render: () => null })
    dispose1()
    expect(getSidebarHub().items.has(id)).toBe(true)
    dispose2()
    expect(getSidebarHub().items.has(id)).toBe(false)
  })
})
