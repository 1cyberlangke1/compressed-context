import type { Plugin } from "@opencode/plugin"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "vitest"

import { waitForCompaction } from "../src/compression/auto/wait.ts"
import { saveCacheHistory } from "../src/compression/cache-history.ts"
import { cacheChains } from "../src/compression/cache-history-state.ts"
import { diffConfig, readMergedConfig } from "../src/compression/config-file.ts"
import { withSessionLock } from "../src/compression/session-lock.ts"
import { loadState, stateKey, type StorageLike } from "../src/compression/state.ts"
import { attachmentTokens } from "../src/shared/media.ts"

describe("round-6 regressions", () => {
  test("P1 #1 saveCacheHistory serializes on shared cacheChains lock", async () => {
    const order: string[] = []
    const sessionID = `r6-lock-${Date.now().toString()}`
    let releaseLock!: () => void
    const lockEntered = new Promise<void>((resolve) => {
      void withSessionLock(cacheChains, sessionID, async () => {
        order.push("chain:start")
        resolve()
        await new Promise<void>((r) => {
          releaseLock = r
        })
        order.push("chain:end")
      })
    })
    await lockEntered

    const store = new Map<string, Parameters<StorageLike["set"]>[1]>()
    const storage: StorageLike = {
      get(key: string) {
        return Promise.resolve(store.get(key))
      },
      set(key: string, value) {
        order.push("save:set")
        store.set(key, value)
        return Promise.resolve()
      },
      remove(key: string) {
        store.delete(key)
        return Promise.resolve()
      },
    }

    const savePromise = saveCacheHistory(storage, sessionID, {
      v: 2,
      samples: [],
      drops: [],
    })
    await new Promise((r) => setTimeout(r, 25))
    expect(order).toEqual(["chain:start"])

    releaseLock()
    await savePromise
    expect(order.indexOf("chain:end")).toBeLessThan(order.indexOf("save:set"))
  })

  test("P1 #3 scripts/e2e-compress.mjs imports readFile from node:fs/promises", async () => {
    const source = await readFile(join(process.cwd(), "scripts/e2e-compress.mjs"), "utf8")
    expect(source).toMatch(/import\s+\{[^}]*\breadFile\b[^}]*\}\s+from\s+["']node:fs\/promises["']/)
  })

  test("P2 #4 waitForCompaction reads fresh storage instead of stale 5s loadState cache", async () => {
    const store = new Map<string, Parameters<StorageLike["set"]>[1]>()
    const sessionID = `r6-wait-${Date.now().toString()}`
    const key = stateKey(sessionID)
    store.set(key, {
      v: 1,
      blocks: [],
    })

    let getCalls = 0
    const storage: StorageLike = {
      get(k: string) {
        getCalls += 1
        return Promise.resolve(store.get(k))
      },
      set(k: string, v) {
        store.set(k, v)
        return Promise.resolve()
      },
      remove(k: string) {
        store.delete(k)
        return Promise.resolve()
      },
    }
    const ctx = { storage } as unknown as Plugin.Context

    // Warm the 5s per-wrapper loadState cache with 0 blocks.
    const cached = await loadState(storage, sessionID)
    expect(cached.blocks).toHaveLength(0)

    // Update storage directly (simulating another wrapper/process recording compaction failure).
    store.set(key, {
      v: 1,
      blocks: [],
      attempts: 1,
      lastError: "external-update",
    })

    const getsBeforeWait = getCalls
    const start = Date.now()
    await waitForCompaction(ctx, sessionID, { blocks: 0, lastError: undefined })
    const elapsed = Date.now() - start

    expect(getCalls).toBeGreaterThan(getsBeforeWait)
    expect(elapsed).toBeLessThan(300)
  })

  test("P2 #5 mergeConfig and diffConfig skip prototype-pollution keys", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-r6-cfg-"))
    try {
      const basePath = join(dir, "base.json")
      const nextPath = join(dir, "next.json")
      await writeFile(basePath, JSON.stringify({ safe: 1 }))
      await writeFile(nextPath, '{"__proto__":{"polluted":true},"constructor":{"x":1},"prototype":{"y":2},"ok":true}')

      const merged = await readMergedConfig([basePath, nextPath])
      expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined()
      expect(Object.prototype.hasOwnProperty.call(merged.values, "__proto__")).toBe(false)
      expect(Object.prototype.hasOwnProperty.call(merged.values, "constructor")).toBe(false)
      expect(Object.prototype.hasOwnProperty.call(merged.values, "prototype")).toBe(false)
      expect(merged.values["ok"]).toBe(true)

      const nextObj = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":{"x":1},"prototype":{"y":2},"ok":true}',
      ) as Record<string, unknown>
      const patch = diffConfig({ ok: false }, nextObj)
      expect(patch).toBeDefined()
      expect(Object.prototype.hasOwnProperty.call(patch ?? {}, "__proto__")).toBe(false)
      expect(Object.prototype.hasOwnProperty.call(patch ?? {}, "constructor")).toBe(false)
      expect(Object.prototype.hasOwnProperty.call(patch ?? {}, "prototype")).toBe(false)
      expect(patch?.["ok"]).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("P2 #6 media token estimators return fallbacks on overflow to Infinity", () => {
    expect(attachmentTokens({ mime: "image/png", width: 1e308, height: 1e308 })).toBe(1_500)
    expect(attachmentTokens({ mime: "audio/mpeg", durationSeconds: Number.MAX_VALUE })).toBe(1_000)
    expect(attachmentTokens({ mime: "video/mp4", durationSeconds: Number.MAX_VALUE })).toBe(10_000)
  })

  test("P2 #8 build-tui.mjs findForbidden checks solid-js/store and @opentui/core", async () => {
    const source = await readFile(join(process.cwd(), "scripts/build-tui.mjs"), "utf8")
    expect(source).toContain("solid-js\\/store")
    expect(source).toContain("@opentui\\/core")
  })
})
