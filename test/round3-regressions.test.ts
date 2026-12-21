import { describe, expect, it, vi } from "vitest"

import { attachmentTokens } from "../src/shared/media.ts"
import { cacheDropsEqual } from "../src/shared/cache-drops-parse.ts"
import type { CacheDrop } from "../src/shared/cache-drops.ts"
import { saveCacheHistory } from "../src/compression/cache-history-io.ts"
import { pendingSamples, stashSamples } from "../src/compression/cache-history-samples.ts"
import { createSettingsController } from "../src/tui/settings-controller.ts"
import { DEFAULT_SETTINGS, normalizeSettings, type Settings } from "../src/shared/settings.ts"
import { createDeferred, createMemoryStorage } from "./helpers.ts"

describe("Round-3 TDD regressions", () => {
  it("#1 jpegSize rejects SOF0 header truncated before low byte of width", () => {
    // SOI (2) + SOF0 marker (2) + length (2) + precision (1) + height (2) + width high byte only (1) = 10 bytes
    // offset after skipping 0xff is 3; offset + 6 = 9 (last valid index), offset + 7 = 10 (out of bounds)
    const truncated = new Uint8Array([
      0xff, 0xd8, // SOI
      0xff, 0xc0, // SOF0
      0x00, 0x11, // length
      0x08, // precision
      0x03, 0xe8, // height = 1000
      0x04, // width high byte only (missing low byte!)
    ])
    // Fallback is 1500 tokens. With the bug, width becomes (0x04 << 8) | 0 = 1024 -> ceil(1024*1000/750) = 1366
    expect(attachmentTokens({ mime: "image/jpeg", data: truncated })).toBe(1500)
  })

  it("#2 saveCacheHistory does not delete newer pendingSampleWrites replaced during await", async () => {
    const base = createMemoryStorage()
    const writeDeferred = createDeferred()
    let firstWrite = true
    const storage = {
      get: (key: string) => base.get(key),
      set: async (key: string, value: Parameters<typeof base.set>[1]) => {
        if (firstWrite && key.includes("samples")) {
          firstWrite = false
          await writeDeferred.promise
        }
        return base.set(key, value)
      },
      remove: (key: string) => base.remove(key),
    }

    const oldSamples = [{ at: 1, input: 50, output: 10, cached: 50, prompt: 100, hit: 50, hitRate: 50, messageID: "m1" }]
    const newSamples = [{ at: 2, input: 20, output: 10, cached: 180, prompt: 200, hit: 180, hitRate: 90, messageID: "m2" }]

    const savePromise = saveCacheHistory(storage, "s-race", { v: 2, samples: oldSamples, drops: [] })
    await Promise.resolve()
    // Simulate a newer stash replacing pendingSampleWrites for the same session while savePromise awaits
    stashSamples(storage, "s-race", newSamples)

    writeDeferred.resolve()
    await savePromise

    expect(pendingSamples(storage, "s-race")).toEqual(newSamples)
  })

  it("#3 settings-controller clears pendingBroadcast when local settingsSet succeeds", async () => {
    let listener: ((event: { data: Settings }) => void) | undefined
    const setDeferred = createDeferred<{ ok: true }>()
    const initial = normalizeSettings({ ...DEFAULT_SETTINGS, triggerPercent: 80 })
    const rpc = {
      settingsGet: vi.fn(() => Promise.resolve(initial)),
      settingsSet: vi.fn(() => setDeferred.promise),
      events: {
        on: vi.fn((_name: string, fn: (event: { data: Settings }) => void) => {
          listener = fn
          return () => undefined
        }),
      },
    }
    const controller = await createSettingsController({
      context: { ui: { toast: { show: vi.fn() } } } as never,
      rpc: rpc as never,
      layers: [],
      callOptions: () => ({}),
      retryDelaysMs: [],
    })

    const updatePromise = controller.updateSettings((draft) => {
      draft.triggerPercent = 70
    })
    await Promise.resolve()

    // Stale external broadcast arrives while our save is in flight
    listener?.({ data: normalizeSettings({ ...initial, triggerPercent: 95 }) })

    // Local save succeeds with triggerPercent = 70
    setDeferred.resolve({ ok: true })
    await updatePromise
    await Promise.resolve()

    // Must keep our committed self-save (70), NOT replay stale broadcast (95)
    expect(controller.settings.triggerPercent).toBe(70)
    controller.dispose()
  })

  it("#4 cacheDropsEqual is independent of object key insertion order", () => {
    const a: CacheDrop = {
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
      cause: "history",
      breakPoint: { segment: "messages[0]", offset: 5, before: "foo", after: "bar" },
    }
    const b: CacheDrop = {
      cause: "history",
      dropPp: 78.89,
      prevHitRate: 88.89,
      prevHit: 80,
      prevPrompt: 90,
      hitRate: 10,
      hit: 10,
      prompt: 100,
      prevMessageID: "m1",
      at: 1000,
      messageID: "m2",
      breakPoint: { after: "bar", before: "foo", offset: 5, segment: "messages[0]" },
    }
    expect(cacheDropsEqual([a], [b])).toBe(true)
  })
})
