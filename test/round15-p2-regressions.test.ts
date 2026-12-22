import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"

import type { Plugin } from "@opencode/plugin"
import { registerSettingsRpc } from "../src/compression/settings-rpc.ts"
import { watchConfigFiles } from "../src/compression/settings-watcher.ts"

describe("round15 P2 regressions (compressed-context)", () => {
  it("CC-C-1: nativeCompactionDisable rejects arbitrary non-opencode config paths", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-r15-p2-rpc-"))
    const victim = join(dir, "secret.json")
    writeFileSync(victim, JSON.stringify({ ok: true }), "utf8")
    let handlers: Record<string, (input: unknown) => Promise<unknown>> = {}
    const ctx = {
      location: { directory: dir },
      storage: {
        get: () => Promise.resolve(undefined),
        set: () => Promise.resolve(undefined),
        delete: () => Promise.resolve(undefined),
      },
      rpc: {
        register: (_def: unknown, impl: Record<string, (input: unknown) => Promise<unknown>>) => {
          handlers = impl
          return Promise.resolve({
            events: { emit: () => Promise.resolve(undefined) },
            dispose: () => Promise.resolve(undefined),
          })
        },
      },
      session: { get: () => Promise.resolve(undefined) },
    } as unknown as Plugin.Context

    const handle = await registerSettingsRpc(ctx)
    try {
      const disable = handlers["nativeCompactionDisable"]
      if (disable === undefined) throw new Error("missing nativeCompactionDisable handler")
      const result = (await disable({ path: victim })) as {
        readonly ok: boolean
        readonly error?: string
      }
      expect(result.ok).toBe(false)
      expect(JSON.parse(readFileSync(victim, "utf8"))).toEqual({ ok: true })
    } finally {
      await handle.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("CC-C-6: markSelfSaved refreshes fingerprint baseline so late events do not trigger onChange", () => {
    vi.useFakeTimers()
    const dir = mkdtempSync(join(tmpdir(), "cc-r15-p2-watch-"))
    const file = join(dir, "config.json")
    writeFileSync(file, JSON.stringify({ a: 1 }), "utf8")
    const onChange = vi.fn()
    const watcher = watchConfigFiles({ files: [file], onChange, debounceMs: 20 })
    try {
      writeFileSync(file, JSON.stringify({ a: 2222222 }), "utf8")
      watcher.markSelfSaved(file)
      vi.advanceTimersByTime(1500)
      expect(onChange).not.toHaveBeenCalled()
    } finally {
      watcher.dispose()
      vi.useRealTimers()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
