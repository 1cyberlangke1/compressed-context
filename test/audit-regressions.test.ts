import { afterEach, describe, expect, it } from "vitest"

import { clearDeletedSessions, markSessionDeleted } from "../src/compression/deleted-sessions.ts"
import { handleCompaction, type CompactionEvent } from "../src/compression/compaction.ts"
import { flushAllScaleFeedback, recordScaleFeedback } from "../src/compression/estimate-scale.ts"
import { backfillDatabaseVectors, type BlinkStaticModel } from "../src/compression/semantic-engine.ts"
import { loadState, type StorageLike } from "../src/compression/state.ts"
import type { TranscriptSearchDb } from "../src/compression/transcript-db.ts"
import type { Plugin } from "@opencode/plugin"
import type { Schema } from "effect"

describe("audit regressions (RED -> GREEN)", () => {
  afterEach(() => {
    clearDeletedSessions()
  })

  it("backfillDatabaseVectors terminates when top batch rows all belong to deleted sessions", async () => {
    markSessionDeleted("deleted-ses")
    let listCalls = 0
    const fakeDb = {
      countUnindexedVectors: () => 64,
      listUnindexedVectors: () => {
        listCalls += 1
        if (listCalls > 5) {
          throw new Error("infinite loop detected in backfillDatabaseVectors")
        }
        return Array.from({ length: 64 }, (_, i) => ({
          id: i + 1,
          sessionID: "deleted-ses",
          plainText: "stale deleted message",
        }))
      },
      upsertVectors: () => undefined,
    } as unknown as TranscriptSearchDb

    const fakeModel: BlinkStaticModel = {
      modelId: "test-model",
      dim: 32,
      vocabSize: 1,
      encode: () => ({
        vec1Bit: new Uint32Array(1),
        vecInt8: new Int8Array(32),
      }),
    }

    const res = await backfillDatabaseVectors(fakeDb, fakeModel)
    expect(res.indexed).toBe(0)
    expect(res.aborted).toBe(false)
    expect(listCalls).toBe(1)
  })

  it("flushAllScaleFeedback does not overwrite a newer recordScaleFeedback factor on disk", async () => {
    const store = new Map<string, unknown>()
    let releaseFirstFlush!: () => void
    let firstFlushEntered!: () => void
    const firstFlushStarted = new Promise<void>((r) => { firstFlushEntered = r })
    const firstFlushGate = new Promise<void>((r) => { releaseFirstFlush = r })
    let setCalls = 0
    let pausedOnce = false

    const storage: StorageLike = {
      get: (key) => Promise.resolve(store.get(key) as never),
      set: async (key, value) => {
        setCalls += 1
        // Pause the downward flush write (setCalls === 2) so a newer upward spike writes first.
        if (!pausedOnce && setCalls === 2) {
          pausedOnce = true
          firstFlushEntered()
          await firstFlushGate
        }
        store.set(key, value)
      },
      remove: (key) => {
        store.delete(key)
        return Promise.resolve()
      },
    }

    const model = { providerID: "openai", id: "gpt-audit-race" }
    // 1. Establish initial persisted factor > 1 (immediate write: setCalls === 1).
    const initial = await recordScaleFeedback(storage, model, { baseTokens: 1000, realTokens: 1400 })
    if (initial === undefined) throw new Error("expected initial factor")
    expect(initial).toBeGreaterThan(1)

    // 2. Record downward decay (deferred write, marked dirty).
    const decayed = await recordScaleFeedback(storage, model, { baseTokens: 1000, realTokens: 1000 })
    if (decayed === undefined) throw new Error("expected decayed factor")
    expect(decayed).toBeLessThan(initial)

    // 3. Start flushAllScaleFeedback; it snapshots the decayed state and pauses inside storage.set.
    const flushPromise = flushAllScaleFeedback(storage)
    await firstFlushStarted

    // 4. While flush is in flight, queue an upward spike (serialized behind flush by withSessionLock).
    const spikePromise = recordScaleFeedback(storage, model, { baseTokens: 1000, realTokens: 2000 })

    // 5. Let the older in-flight flush complete, then await the queued spike.
    releaseFirstFlush()
    await flushPromise
    const spiked = await spikePromise
    if (spiked === undefined) throw new Error("expected spiked factor")
    expect(spiked).toBeGreaterThan(decayed)

    // 6. Verify disk still holds the newer spiked factor, NOT the stale decayed snapshot.
    const key = [...store.keys()][0]
    if (key === undefined) throw new Error("expected persisted key")
    const persisted = store.get(key) as { factor: number }
    expect(persisted.factor).toBeCloseTo(spiked, 6)
  })

  it("compaction does not save phase: 2 when stage 2 aborts with empty chain", async () => {
    const map = new Map<string, Schema.Json>()
    const storage: StorageLike = {
      get: (key) => Promise.resolve(map.get(key)),
      set: (key, value) => {
        map.set(key, value)
        return Promise.resolve()
      },
      remove: (key) => {
        map.delete(key)
        return Promise.resolve()
      },
    }
    const ctx = {
      directory: "/tmp",
      worktree: "/tmp",
      storage,
      session: {
        messages: () => Promise.resolve([]),
      },
    } as unknown as Plugin.Context
    const abort = new AbortController()
    abort.abort()
    const event = {
      sessionID: "ses-empty-aborted",
      model: { providerID: "openai", id: "gpt-4o", limit: { context: 128000 } },
      messages: [],
      signal: abort.signal,
    } as unknown as CompactionEvent

    await expect(handleCompaction(ctx, event)).rejects.toThrow("compaction aborted")
    const state = await loadState(storage, "ses-empty-aborted")
    expect(state.blocks.length).toBe(0)
    expect(state.pending).toBeUndefined()
    expect(state.phase).toBeUndefined()
  })
})
