import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { clearDeletedSessions, isSessionDeleted, markSessionDeleted } from "../src/compression/deleted-sessions.ts"
import { readSessionSnapshot, rememberSessionSnapshot } from "../src/compression/session-ownership.ts"
import { clearConfigCache, loadSettings } from "../src/compression/settings.ts"
import { loadState, rememberStateCache } from "../src/compression/state/cache.ts"
import { resolveLimit } from "../src/compression/window-limit.ts"
import { checkLatestVersion } from "../src/shared/update.ts"
import { registerSettingsRpc } from "../src/compression/settings-rpc.ts"

const tempDirs: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  clearDeletedSessions()
  clearConfigCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe("Round 16 regressions (compressed-context)", () => {
  it("CC-R16-1: clock rollback expires deletion tombstones", () => {
    const nowSpy = vi.spyOn(Date, "now")
    nowSpy.mockReturnValue(1_000_000)
    markSessionDeleted("sess-rollback")
    expect(isSessionDeleted("sess-rollback")).toBe(true)

    nowSpy.mockReturnValue(999_000)
    expect(isSessionDeleted("sess-rollback")).toBe(false)
  })

  it("CC-R16-4: clock rollback refetches session snapshot", async () => {
    const nowSpy = vi.spyOn(Date, "now")
    nowSpy.mockReturnValue(1_000_000)

    const get = vi.fn(() => Promise.resolve({ id: "sess-own", directory: "/tmp" }))
    const ctx = { session: { get } } as never
    rememberSessionSnapshot(ctx, "sess-own", { id: "sess-old", directory: "/tmp" } as never)

    nowSpy.mockReturnValue(999_000)
    const fresh = await readSessionSnapshot(ctx, "sess-own", 60_000)
    expect(get).toHaveBeenCalledTimes(1)
    expect((fresh as { id: string }).id).toBe("sess-own")
  })

  it("CC-R16-5: clock rollback invalidates merged config cache", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-r16-settings-"))
    tempDirs.push(dir)
    const cfgPath = join(dir, "compressed-context.json")
    writeFileSync(cfgPath, JSON.stringify({ enabled: true }), "utf8")

    const nowSpy = vi.spyOn(Date, "now")
    nowSpy.mockReturnValue(1_000_000)
    const ctx = { location: { directory: dir } } as never
    const first = await loadSettings(ctx, [cfgPath])
    expect(first.enabled).toBe(true)

    writeFileSync(cfgPath, JSON.stringify({ enabled: false }), "utf8")
    nowSpy.mockReturnValue(999_000)
    const second = await loadSettings(ctx, [cfgPath])
    expect(second.enabled).toBe(false)
  })

  it("CC-R16-6: clock rollback invalidates state read cache", async () => {
    const nowSpy = vi.spyOn(Date, "now")
    nowSpy.mockReturnValue(1_000_000)

    let gets = 0
    const storage = {
      get: () => {
        gets += 1
        return Promise.resolve(undefined)
      },
      set: () => Promise.resolve(undefined),
      delete: () => Promise.resolve(undefined),
    }
    rememberStateCache(storage as never, "sess-state", { blocks: [], pending: undefined } as never)

    nowSpy.mockReturnValue(999_000)
    await loadState(storage as never, "sess-state")
    expect(gets).toBe(1)
  })

  it("CC-R16-7: clock rollback invalidates model context limit cache", async () => {
    const nowSpy = vi.spyOn(Date, "now")
    nowSpy.mockReturnValue(1_000_000)

    let calls = 0
    const ctx = {
      model: {
        list: () => {
          calls += 1
          return Promise.resolve({
            data: [
              {
                providerID: "r16",
                id: "rollback-model",
                limit: { context: calls === 1 ? 100_000 : 200_000 },
              },
            ],
          })
        },
      },
      storage: {
        get: () => Promise.resolve(undefined),
        set: () => Promise.resolve(undefined),
      },
    } as never

    const first = await resolveLimit(ctx, { providerID: "r16", id: "rollback-model" }, "auto")
    expect(first).toBe(100_000)
    expect(calls).toBe(1)

    nowSpy.mockReturnValue(999_000)
    const second = await resolveLimit(ctx, { providerID: "r16", id: "rollback-model" }, "auto")
    expect(second).toBe(200_000)
    expect(calls).toBe(2)
  })

  it("CC-R16-8: clock rollback invalidates npm update check cache", async () => {
    const nowSpy = vi.spyOn(Date, "now")
    nowSpy.mockReturnValue(1_000_000)

    let fetches = 0
    const fetcher = () => {
      fetches += 1
      return Promise.resolve(
        new Response(JSON.stringify({ version: fetches === 1 ? "1.0.0" : "2.0.0" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
    }

    const first = await checkLatestVersion({ currentVersion: "1.0.0", packageName: "r16-pkg", fetcher })
    expect(first.kind).toBe("up-to-date")
    expect(fetches).toBe(1)

    nowSpy.mockReturnValue(999_000)
    const second = await checkLatestVersion({ currentVersion: "1.0.0", packageName: "r16-pkg", fetcher })
    expect(second.kind).toBe("update-available")
    expect(fetches).toBe(2)
  })

  it("CC-R16-12: nativeCompactionDisable allows project subdir names starting with '..'", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-r16-rpc-"))
    tempDirs.push(dir)
    const sub = join(dir, "..config")
    mkdirSync(sub, { recursive: true })
    const cfg = join(sub, "opencode.json")
    writeFileSync(cfg, JSON.stringify({ compaction: { auto: true } }), "utf8")

    let handlers: Record<string, (input: unknown) => Promise<unknown>> = {}
    const ctx = {
      location: { directory: dir },
      storage: { get: () => Promise.resolve(undefined), set: () => Promise.resolve(undefined) },
      rpc: {
        register: (_spec: unknown, defs: Record<string, (input: unknown) => Promise<unknown>>) => {
          handlers = defs
          return Promise.resolve({
            events: { emit: () => Promise.resolve(undefined) },
            dispose: () => Promise.resolve(undefined),
          })
        },
      },
    } as never

    const registered = await registerSettingsRpc(ctx)
    try {
      const res = (await handlers["nativeCompactionDisable"]?.({ path: cfg })) as { ok: boolean; error?: string }
      expect(res.ok).toBe(true)
    } finally {
      await registered.dispose()
    }
  })
})
