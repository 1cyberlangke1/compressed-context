import { describe, expect, it } from "vitest"

import { loadCacheHistory, saveCacheHistory } from "../src/compression/cache-history.ts"
import { flushCacheHistorySamples, stashSamples } from "../src/compression/cache-history-samples.ts"
import { clearDeletedSessions } from "../src/compression/deleted-sessions.ts"
import { forgetSession } from "../src/compression/events/cleanup.ts"
import { loadState, stateKey, type StorageLike } from "../src/compression/state.ts"
import { createStateStore } from "../src/compression/state-store.ts"
import { hitRatePercent } from "../src/shared/cache.ts"
import { sliceCodePoints } from "../src/shared/cache-drops-text.ts"
import { toolResultText } from "../src/shared/parts.ts"

describe("round 8 regressions (compressed-context)", () => {
  it("forgetSession serializes with in-flight stateStore.transact so deleted state is not resurrected", async () => {
    const sid = "ses_r8_forget_race"
    clearDeletedSessions()
    const map = new Map<string, unknown>()
    let releaseSet: (() => void) | undefined
    let notifySetStarted!: () => void
    const setStarted = new Promise<void>((r) => {
      notifySetStarted = r
    })
    const storage: StorageLike = {
      get: (key) => Promise.resolve(map.get(key) as never),
      set: async (key, value) => {
        if (key === stateKey(sid)) {
          notifySetStarted()
          await new Promise<void>((r) => {
            releaseSet = r
          })
        }
        map.set(key, value)
      },
      remove: (key) => {
        map.delete(key)
        return Promise.resolve()
      },
    }
    const store = createStateStore(storage)
    const tx = store.transact(sid, (state) => ({
      next: { ...state, attempts: 7 },
      result: undefined,
    }))
    await setStarted
    const forget = forgetSession(
      {
        storage,
        location: { directory: "/tmp" },
      } as never,
      sid,
    )
    releaseSet?.()
    await Promise.all([tx, forget])

    expect(map.get(stateKey(sid))).toBeUndefined()
    const reloaded = await loadState(storage, sid)
    expect(reloaded.attempts).toBe(0)
    clearDeletedSessions()
  })

  it("flushCacheHistorySamples re-reads pending buffer inside lock and does not resurrect cleared samples", async () => {
    const sid = "ses_r8_cache_flush_race"
    const map = new Map<string, unknown>()
    let releaseSave!: () => void
    let notifySaveStarted!: () => void
    const saveStarted = new Promise<void>((r) => {
      notifySaveStarted = r
    })
    let interceptSave = true
    const storage: StorageLike = {
      get: (key) => Promise.resolve(map.get(key) as never),
      set: async (key, value) => {
        if (interceptSave && key.startsWith("cache:samples:")) {
          interceptSave = false
          notifySaveStarted()
          await new Promise<void>((r) => {
            releaseSave = r
          })
        }
        map.set(key, value)
      },
      remove: (key) => {
        map.delete(key)
        return Promise.resolve()
      },
    }

    stashSamples(storage, sid, [
      { messageID: "m1", at: 1000, input: 150, output: 10, cached: 50, hitRate: 33.33 },
    ])
    const savePromise = saveCacheHistory(storage, sid, { v: 2, samples: [], drops: [] })
    await saveStarted
    const flushPromise = flushCacheHistorySamples(storage, sid)
    releaseSave()
    await Promise.all([savePromise, flushPromise])

    const loaded = await loadCacheHistory(storage, sid)
    expect(loaded.samples).toEqual([])
  })

  it("toolResultText terminates cleanly on circular tool result objects", () => {
    const cyc: Record<string, unknown> = {}
    cyc["content"] = cyc
    expect(toolResultText(cyc)).toBe("")

    const cyc2: Record<string, unknown> = {}
    cyc2["output"] = { value: cyc2 }
    expect(toolResultText(cyc2)).toBe("")
  })

  it("hitRatePercent returns 0 instead of NaN for NaN or Infinity inputs", () => {
    expect(hitRatePercent(Number.NaN, 10)).toBe(0)
    expect(hitRatePercent(10, Number.NaN)).toBe(0)
    expect(hitRatePercent(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)).toBe(0)
    expect(hitRatePercent(Number.POSITIVE_INFINITY, 10)).toBe(0)
    expect(hitRatePercent(10, Number.POSITIVE_INFINITY)).toBe(0)
  })

  it("sliceCodePoints reports truncated: true when limitCp <= 0 and startCp is inside the string", () => {
    expect(sliceCodePoints("a😀b", 1, 0)).toEqual({ text: "", truncated: true })
    expect(sliceCodePoints("a😀b", 2, -1)).toEqual({ text: "", truncated: true })
    expect(sliceCodePoints("a😀b", 3, 0)).toEqual({ text: "", truncated: false })
  })
})
