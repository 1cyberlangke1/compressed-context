import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, it } from "vitest"

import { saveCacheHistory, loadCacheHistoryLight } from "../src/compression/cache-history-io.ts"
import { pendingSamples, stashSamples } from "../src/compression/cache-history-samples.ts"
import { resolveDecompress } from "../src/compression/decompress.ts"
import { clearDeletedSessions, markSessionDeleted } from "../src/compression/deleted-sessions.ts"
import { flushAllScaleFeedback, recordScaleFeedback } from "../src/compression/estimate-scale.ts"
import { acquireCompactionLock, endCompaction } from "../src/compression/inflight.ts"
import { waitForCompaction } from "../src/compression/auto/wait.ts"
import { deliverPaginatedText } from "../src/compression/search-context-render.ts"
import { backfillDatabaseVectors, type BlinkStaticModel } from "../src/compression/semantic-engine.ts"
import { createStateStore } from "../src/compression/state-store.ts"
import { saveState, type State, type StorageLike } from "../src/compression/state.ts"
import { createTempFileStore } from "../src/compression/temp-files.ts"
import { openTranscriptSearchDb } from "../src/compression/transcript-db.ts"
import { expandSourceIds } from "../src/shared/blocks.ts"
import type { CacheSample } from "../src/shared/cache.ts"
import { segmentTextOf } from "../src/shared/cache-drops-json.ts"
import { attachmentTokens } from "../src/shared/media.ts"
import { normalizeModelOverrides } from "../src/shared/settings-normalize.ts"
import { collectBuckets } from "../src/shared/tokens-collect.ts"
import type { Plugin } from "@opencode/plugin"
import type { Schema } from "effect"

function memoryStorage(backing = new Map<string, unknown>()): StorageLike {
  return {
    get: (key) => Promise.resolve(backing.get(key) as Schema.Json | undefined),
    set: (key, value) => {
      backing.set(key, value)
      return Promise.resolve()
    },
    remove: (key) => {
      backing.delete(key)
      return Promise.resolve()
    },
  }
}

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe("Round-5 regressions (RED -> GREEN)", () => {
  afterEach(() => {
    clearDeletedSessions()
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
    }
  })

  it("P1 #1 state-store.transact reads directly from storage instead of stale per-wrapper cache", async () => {
    const backing = new Map<string, unknown>()
    const storeA = memoryStorage(backing)
    const storeB = memoryStorage(backing)
    const stateStoreA = createStateStore(storeA)
    const stateStoreB = createStateStore(storeB)

    const initial: State = { blocks: [], attempts: 0 }
    await saveState(storeA, "s-stale", initial)
    expect(await stateStoreA.read("s-stale")).toEqual(initial)

    // Another wrapper updates the underlying storage directly (simulating cross-location write)
    const updated: State = {
      blocks: [
        {
          id: "b1",
          tier: 1,
          height: 1,
          order: 1,
          fromId: "m1",
          toId: "m2",
          sourceTokens: 500,
          summaryTokens: 50,
          at: 1000,
          summary: { format: "markdown", title: "ext", text: "body" },
        },
      ],
      attempts: 0,
    }
    await saveState(storeB, "s-stale", updated)
    expect(await stateStoreB.read("s-stale")).toEqual(updated)

    // transact() on storeA MUST see storeB's write immediately, not stale 5s cache
    const seenCount = await stateStoreA.transact("s-stale", (state) => ({
      result: state.blocks.length,
    }))
    expect(seenCount).toBe(1)
  })

  it("P1 #2 writeMedia enforceCap does not delete in-progress streamed text filePath", async () => {
    const dir = makeTempDir("cc-r5-media-")
    const store = createTempFileStore({ directory: dir, cap: 1 })
    const sessionID = "s-media-protect"
    const streamedPath = await store.writeText(sessionID, "b1", "STREAMED_HEADER\n", 1)

    // Writing media with cap=1 while streamedPath is protected must NOT unlink streamedPath
    const mediaPath = await store.writeMedia(
      sessionID,
      "b1",
      0,
      Buffer.from("hello").toString("base64"),
      "pic.bin",
      1,
      streamedPath,
    )
    expect(mediaPath).not.toBe(streamedPath)
    expect(readFileSync(streamedPath, "utf8")).toBe("STREAMED_HEADER\n")

    // Verify resolveDecompress with cap=1 preserves streamed content when media is rendered after spillover
    const backing = new Map<string, unknown>()
    const kv = memoryStorage(backing)
    await saveState(kv, sessionID, {
      blocks: [
        {
          id: "b1",
          tier: 1,
          height: 1,
          order: 1,
          fromId: "m1",
          toId: "m2",
          sourceTokens: 1000,
          summaryTokens: 100,
          at: 1000,
          summary: { format: "markdown", title: "s", text: "body" },
        },
      ],
      attempts: 0,
    })
    const res = await resolveDecompress(
      { block: "b1" },
      { storage: kv },
      sessionID,
      { inlineMax: 10, tempCap: 1, showTokens: false, tempFiles: store },
    )
    expect(res.status).toBe("ok")
  })

  it("P1 #3 waitForCompaction returns promptly after in-flight transitions to idle without state change", async () => {
    const backing = new Map<string, unknown>()
    const kv = memoryStorage(backing)
    const ctx = { storage: kv } as unknown as Plugin.Context
    const sessionID = "s-wait-idle"

    const token = acquireCompactionLock(sessionID)
    expect(token).toBeDefined()
    setTimeout(() => {
      endCompaction(sessionID, token)
    }, 50)

    const started = Date.now()
    await waitForCompaction(ctx, sessionID, { blocks: 0, lastError: undefined })
    const elapsed = Date.now() - started
    expect(elapsed).toBeLessThan(3_000)
  })

  it("P1 #4 saveCacheHistory serializes concurrent writes per session and preserves newer pending samples", async () => {
    const backing = new Map<string, unknown>()
    let writeCount = 0
    let releaseFirst!: () => void
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const kv: StorageLike = {
      get: (key) => Promise.resolve(backing.get(key) as Schema.Json | undefined),
      set: async (key, value) => {
        if (key.includes("cache:samples")) {
          writeCount += 1
          if (writeCount === 1) {
            await firstBlocked
          }
        }
        backing.set(key, value)
      },
      remove: (key) => {
        backing.delete(key)
        return Promise.resolve()
      },
    }

    const s1: CacheSample[] = [{ messageID: "m1", at: 1, input: 100, output: 10, cached: 50, hitRate: 50 }]
    const s2: CacheSample[] = [
      { messageID: "m1", at: 1, input: 100, output: 10, cached: 50, hitRate: 50 },
      { messageID: "m2", at: 2, input: 120, output: 15, cached: 80, hitRate: 66.7 },
    ]
    const p1 = saveCacheHistory(kv, "s-lock", { v: 2, samples: s1, drops: [] })
    await Promise.resolve()
    // Simulate newer sample arriving while p1 is in flight
    stashSamples(kv, "s-lock", s2)
    releaseFirst()
    await p1

    expect(pendingSamples(kv, "s-lock")).toEqual(s2)
    const loaded = await loadCacheHistoryLight(kv, "s-lock")
    expect(loaded.samples).toEqual(s2)
  })

  it("P1 #5 estimate-scale locks on same key for flushAllScaleFeedback when providerID contains /", async () => {
    const backing = new Map<string, unknown>()
    const model = { providerID: "openrouter/anthropic", id: "claude-sonnet-4" }
    const exactKey = `estimate:scale:${model.providerID}/${model.id}`
    backing.set(exactKey, { version: 1, factor: 2.0, samples: 1, updatedAt: Date.now() })

    let sawConcurrentWrite = false
    let activeWrites = 0
    const kv: StorageLike = {
      get: (key) => Promise.resolve(backing.get(key) as Schema.Json | undefined),
      set: async (key, value) => {
        activeWrites += 1
        if (activeWrites > 1) sawConcurrentWrite = true
        await new Promise((r) => setTimeout(r, 25))
        backing.set(key, value)
        activeWrites -= 1
      },
      remove: (key) => {
        backing.delete(key)
        return Promise.resolve()
      },
    }

    // Trigger downward decay so entry is marked dirty and pending flush
    await recordScaleFeedback(kv, model, { baseTokens: 100, realTokens: 100 })
    // Run flush concurrently with another recordScaleFeedback
    await Promise.all([
      flushAllScaleFeedback(kv),
      recordScaleFeedback(kv, model, { baseTokens: 100, realTokens: 100 }),
    ])
    expect(sawConcurrentWrite).toBe(false)
  })

  // P2 #12 intentionally skipped: test/compression.test.ts asserts small transcripts (> MIN_SUMMARY_CHARS, < MIN_SOURCE_CHARS) still fold T1.

  it("P2 #13 transcript-db does not fall through from trigram to token/LIKE when offset > 0", async () => {
    const dir = makeTempDir("cc-r5-db-")
    const db = await openTranscriptSearchDb(join(dir, "t.sqlite"))
    try {
      db.saveBlock("s1", { id: "b1", fromId: "m1", toId: "m1" }, [
        { role: "user", content: [{ type: "text", text: "foobar matching message one" }] },
      ])
      const page0 = db.search("s1", "foobar", { limit: 10, offset: 0 })
      expect(page0.length).toBeGreaterThanOrEqual(1)
      const pagePastEnd = db.search("s1", "foobar", { limit: 10, offset: 10 })
      expect(pagePastEnd).toEqual([])
    } finally {
      db.close()
    }
  })

  it("P2 #14 backfillDatabaseVectors advances cursor past 64 deleted-session rows to older valid rows", async () => {
    const dir = makeTempDir("cc-r5-vec-")
    const db = await openTranscriptSearchDb(join(dir, "v.sqlite"))
    try {
      // Insert 1 valid old row (id=1)
      db.saveBlock("valid-ses", { id: "b1", fromId: "m1", toId: "m1" }, [
        { role: "user", content: [{ type: "text", text: "important valid older message" }] },
      ])
      // Insert 64 newer rows belonging to a deleted session
      const deletedMessages = Array.from({ length: 64 }, (_, i) => ({
        role: "user" as const,
        content: [{ type: "text" as const, text: `deleted message ${i.toString()}` }],
      }))
      db.saveBlock("deleted-ses-r5", { id: "b1", fromId: "m1", toId: "m64" }, deletedMessages)
      markSessionDeleted("deleted-ses-r5")

      const fakeModel: BlinkStaticModel = {
        modelId: "test-r5",
        dim: 32,
        vocabSize: 1,
        encode: () => ({ vec1Bit: new Uint32Array(1), vecInt8: new Int8Array(32) }),
      }

      const res = await backfillDatabaseVectors(db, fakeModel)
      expect(res.indexed).toBe(1)
      expect(res.aborted).toBe(false)
    } finally {
      db.close()
    }
  })

  it("P2 #15 deliverPaginatedText does not split UTF-16 surrogate pairs at page boundaries", async () => {
    const body = "aaaa😀bbbb" // "aaaa" (0..3), 😀 high (4) low (5), "bbbb" (6..9)
    const page1 = await deliverPaginatedText({
      body,
      sessionID: "s-surr",
      tag: "b1",
      inlineMax: 5,
      tempCap: 5,
      charOffset: 0,
      explicitCharOffset: true,
      showTokens: false,
    })
    expect(page1.content).toBe("aaaa\n\n[next: charOffset=4 (4/10 chars)]")
    expect(page1.output.nextCharOffset).toBe(4)

    // Starting mid-surrogate pair (index 5 = low surrogate) should advance to 6
    const pageMid = await deliverPaginatedText({
      body,
      sessionID: "s-surr",
      tag: "b1",
      inlineMax: 5,
      tempCap: 5,
      charOffset: 5,
      explicitCharOffset: true,
      showTokens: false,
    })
    expect(pageMid.content).toBe("bbbb")
  })

  it("P2 #16 attachmentTokens returns fallback for zero or negative audio/video duration", () => {
    expect(attachmentTokens({ mime: "audio/mp3", durationSeconds: 0 })).toBe(1_000)
    expect(attachmentTokens({ mime: "audio/mp3", durationSeconds: -5 })).toBe(1_000)
    expect(attachmentTokens({ mime: "video/mp4", durationSeconds: 0 })).toBe(10_000)
    expect(attachmentTokens({ mime: "video/mp4", durationSeconds: -2 })).toBe(10_000)
  })

  it("P2 #17 collectBuckets prefers part.media.mediaType over source.mediaType", () => {
    const buckets = collectBuckets({
      system: [],
      tools: {},
      messages: [
        {
          role: "user",
          content: [
            {
              type: "media",
              media: {
                mediaType: "audio/wav",
                info: { durationSeconds: 10 },
                source: { type: "base64", data: "" },
              },
            },
          ],
        },
      ],
    })
    // 10s * 32 tokens/s = 320 (not FILE_FALLBACK_TOKENS)
    expect(buckets.media.extra).toBeGreaterThan(0)
    expect(buckets.media.extra).toBe(attachmentTokens({ mime: "audio/wav", durationSeconds: 10 }))
  })

  it("P2 #18 normalizeModelOverrides drops __proto__, constructor, prototype keys", () => {
    const crafted = JSON.parse(
      '{"__proto__":{"triggerPercent":80},"constructor":{"triggerPercent":80},"prototype":{"triggerPercent":80},"gpt-4":{"triggerPercent":80}}',
    ) as unknown
    const result = normalizeModelOverrides(crafted)
    expect(Object.prototype.hasOwnProperty.call(result, "__proto__")).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(result, "constructor")).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(result, "prototype")).toBe(false)
    expect(result["gpt-4"]?.triggerPercent).toBe(80)
    expect(({} as Record<string, unknown>)["triggerPercent"]).toBeUndefined()
  })

  it("P2 #19 expandSourceIds caps huge ranges instead of throwing RangeError/OOM", () => {
    const expanded = expandSourceIds({ sourceRange: { first: "b1", last: "b1000000000" } })
    expect(expanded.length).toBe(0)
  })

  it("P2 #20 segmentTextOf checks exact property name before applying array-index regex", () => {
    const body = JSON.stringify({ "foo[0]": "literal-key", foo: ["array-elem"] })
    expect(segmentTextOf(body, "foo[0]")).toBe('"literal-key"')
  })

  it("P2 #24 displayColumn uses Bun.stringWidth accurately for ASCII and CJK", () => {
    const helperUrl = pathToFileURL(resolve("scripts/lib/real-tui-e2e.mjs")).href
    const out = execFileSync(
      process.execPath,
      [
        "-e",
        `import { displayColumn } from ${JSON.stringify(helperUrl)}; console.log(JSON.stringify([displayColumn("abc def", 4), displayColumn("你好world", 2)]))`,
      ],
      { encoding: "utf8" },
    )
    expect(JSON.parse(out.trim())).toEqual([4, 4])
  })
})
