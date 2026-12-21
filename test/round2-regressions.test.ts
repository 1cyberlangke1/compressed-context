import { existsSync } from "node:fs"
import { join } from "node:path"
import { EventEmitter } from "node:events"
import { Readable } from "node:stream"
import { afterEach, describe, expect, it, vi } from "vitest"

import { renderContextTree, deliverPaginatedText } from "../src/compression/search-context-render.ts"
import { diffRequests } from "../src/shared/cache-drops-diff.ts"
import { removeConfigValues } from "../src/compression/config-file.ts"
import { saveCacheHistory, loadCacheHistoryLight } from "../src/compression/cache-history-io.ts"
import { stashSamples, flushAllCacheHistorySamples } from "../src/compression/cache-history-samples.ts"
import { markSessionDeleted, clearDeletedSessions } from "../src/compression/deleted-sessions.ts"
import { hitRatePercent } from "../src/shared/cache.ts"
import { idNumber, formatSourceSegments } from "../src/shared/blocks.ts"
import { checkLatestVersion, startUpdate } from "../src/shared/update.ts"
import { attachmentTokens } from "../src/shared/media.ts"
import { validateSummary } from "../src/compression/validate.ts"
import { forEachScannedEntry } from "../src/shared/scan.ts"
import { errorText } from "../src/shared/error-text.ts"
import { sanitizeLimitInput } from "../src/shared/settings-parse.ts"
import { sliceCodePoints } from "../src/shared/cache-drops-text.ts"
import { diffLines } from "../src/shared/line-diff.ts"
import { cacheDropsEqual } from "../src/shared/cache-drops-parse.ts"
import { createMemoryStorage, createDeferred, createTempDirTracker } from "./helpers.ts"
import type { State, Block } from "../src/compression/state.ts"
import type { CacheDrop } from "../src/shared/cache-drops.ts"
import { createSettingsController } from "../src/tui/settings-controller.ts"
import { DEFAULT_SETTINGS, normalizeSettings, type Settings } from "../src/shared/settings.ts"

const tempTracker = createTempDirTracker()
function makeTempDir(prefix: string): string {
  return tempTracker.make(prefix)
}

afterEach(() => {
  clearDeletedSessions()
  tempTracker.cleanup()
})

function makeBlock(id: string, order: number, sourceBlockIds?: readonly string[], title = id): Block {
  return {
    id,
    tier: sourceBlockIds ? 2 : 1,
    height: sourceBlockIds ? 2 : 1,
    summary: {
      title,
      goal: "goal",
      constraints: [],
      decisions: [],
      open_items: [],
      files: [],
      facts: [],
      progress: { completed: [], active: [], blocked: [] },
    },
    fromId: `m${order.toString()}`,
    toId: `m${order.toString()}`,
    sourceTokens: 100,
    summaryTokens: 10,
    at: order,
    order,
    ...(sourceBlockIds ? { sourceBlockIds } : {}),
  }
}

describe("Round-2 TDD regressions", () => {
  it("#1 settings-controller buffers delayed settingsUpdated while writes are in flight", async () => {
    let listener: ((event: { data: Settings }) => void) | undefined
    const d1 = createDeferred<{ ok: true }>()
    const d2 = createDeferred<{ ok: true }>()
    let callCount = 0
    const initial = normalizeSettings({ ...DEFAULT_SETTINGS, triggerPercent: 80 })
    const rpc = {
      settingsGet: vi.fn(() => Promise.resolve(initial)),
      settingsSet: vi.fn(() => {
        callCount += 1
        return callCount === 1 ? d1.promise : d2.promise
      }),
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

    const p1 = controller.updateSettings((draft) => {
      draft.triggerPercent = 70
    })
    const p2 = controller.updateSettings((draft) => {
      draft.triggerPercent = 60
    })
    await Promise.resolve()
    // First write completes, server emits delayed settingsUpdated with 70 while p2 (60) is in flight
    d1.resolve({ ok: true })
    await p1
    await Promise.resolve()
    expect(controller.settings.triggerPercent).toBe(60)
    listener?.({ data: normalizeSettings({ ...initial, triggerPercent: 70 }) })
    expect(controller.settings.triggerPercent).toBe(60)

    d2.resolve({ ok: true })
    await p2
    controller.dispose()
  })

  it("#5 renderContextTree keeps child B and its subtree for length-2 chain A -> B", () => {
    const state: State = {
      blocks: [
        makeBlock("b1", 1, ["b2"], "RootA"),
        makeBlock("b2", 2, undefined, "ChildB"),
      ],
      attempts: 0,
    }
    const rendered = renderContextTree(state, true) ?? ""
    expect(rendered).toContain("b1")
    expect(rendered).toContain("b2")
    expect(rendered).toContain("ChildB")
  })

  it("#6 diffRequests distinguishes scalar/object vs 1-element array", () => {
    const res = diffRequests(JSON.stringify({ a: 1 }), JSON.stringify({ a: [1] }))
    expect(res.cause).not.toBe("none")
  })

  it("#7 removeConfigValues does not create a missing file", async () => {
    const dir = makeTempDir("cfg-missing-")
    const missing = join(dir, "does-not-exist.jsonc")
    const result = await removeConfigValues(missing, [["models"]])
    expect(result.ok).toBe(true)
    expect(existsSync(missing)).toBe(false)
  })

  it("#8 saveCacheHistory clears pendingSampleWrites so stale samples do not resurrect", async () => {
    const storage = createMemoryStorage()
    const sid = "ses_r2_8"
    stashSamples(storage, sid, [{ messageID: "old", at: 1, input: 100, output: 0, cached: 10, hitRate: 10 }])
    await saveCacheHistory(storage, sid, {
      v: 2,
      samples: [{ messageID: "new", at: 2, input: 100, output: 0, cached: 90, hitRate: 90 }],
      drops: [],
    })
    const light = await loadCacheHistoryLight(storage, sid)
    expect(light.samples.map((s) => s.messageID)).toEqual(["new"])
    await flushAllCacheHistorySamples(storage)
    const afterFlush = await loadCacheHistoryLight(storage, sid)
    expect(afterFlush.samples.map((s) => s.messageID)).toEqual(["new"])
  })

  it("#9 hitRatePercent avoids floating-point truncation (100, 57) -> 57", () => {
    expect(hitRatePercent(100, 57)).toBe(57)
    expect(hitRatePercent(1000, 290)).toBe(29)
    expect(hitRatePercent(1000, 999.99)).toBe(99.99)
  })

  it("#10 idNumber rejects bare 'b' and formatSourceSegments deduplicates ['b3','b3','b4']", () => {
    expect(idNumber("b")).toBeUndefined()
    expect(formatSourceSegments(["b3", "b3", "b4"])).toBe("#b3…#b4")
  })

  it("#11 checkLatestVersion cancels non-2xx body and startUpdate listens for stream errors", async () => {
    const cancel = vi.fn(() => Promise.resolve())
    const res = await checkLatestVersion({
      currentVersion: "1.0.0",
      bypassCache: true,
      fetcher: () =>
        Promise.resolve({
          ok: false,
          status: 500,
          body: { cancel },
        } as unknown as Response),
    })
    expect(res.kind).toBe("failed")
    expect(cancel).toHaveBeenCalledTimes(1)

    const out = new Readable({ read: () => undefined })
    const err = new Readable({ read: () => undefined })
    const childEvents = new EventEmitter()
    const resultPromise = startUpdate({
      spawn: () => ({
        stdout: out,
        stderr: err,
        onError: (fn) => childEvents.once("error", fn),
        onClose: (fn) => childEvents.once("close", fn),
      }),
    })
    expect(() => out.emit("error", new Error("boom-out"))).not.toThrow()
    expect(() => err.emit("error", new Error("boom-err"))).not.toThrow()
    childEvents.emit("close", 0)
    await expect(resultPromise).resolves.toMatchObject({ ok: true })
  })

  it("#12 media attachmentTokens rejects NaN/Infinity and jpegSize skips fill bytes & standalone markers", () => {
    expect(Number.isFinite(attachmentTokens({ mime: "image/png", width: Number.NaN, height: 100 }))).toBe(true)
    expect(Number.isFinite(attachmentTokens({ mime: "image/png", width: Number.POSITIVE_INFINITY, height: 100 }))).toBe(true)
    expect(Number.isFinite(attachmentTokens({ mime: "audio/mpeg", durationSeconds: Number.NaN }))).toBe(true)
    expect(Number.isFinite(attachmentTokens({ mime: "video/mp4", durationSeconds: Number.POSITIVE_INFINITY }))).toBe(true)

    // Minimal JPEG with SOI, 0xff fill bytes, standalone RST0 (0xff 0xd0), and SOF0 1000x500
    const jpeg = new Uint8Array([
      0xff, 0xd8, // SOI
      0xff, 0xff, 0xd0, // fill byte + standalone RST0 (no length)
      0xff, 0xc0, 0x00, 0x11, 0x08, // SOF0, len=17, precision=8
      0x01, 0xf4, // height = 500
      0x03, 0xe8, // width = 1000
      0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    ])
    expect(attachmentTokens({ mime: "image/jpeg", data: jpeg })).toBe(Math.max(258, Math.ceil((1000 * 500) / 750)))
  })

  it("#13a deliverPaginatedText clamps negative charOffset", async () => {
    const res = await deliverPaginatedText({
      body: "abcdefghij",
      sessionID: "s",
      tag: "t",
      inlineMax: 5,
      tempCap: 1000,
      charOffset: -3,
      explicitCharOffset: true,
      showTokens: false,
    })
    expect(res.content.startsWith("abcde")).toBe(true)
  })

  it("#13b validateSummary rejects blank strings in progress fields", () => {
    const summary = {
      title: "Title",
      goal: "Goal text that is long enough to pass validation",
      constraints: [],
      decisions: [],
      open_items: [],
      files: [],
      facts: [],
      progress: { completed: ["   "], active: [], blocked: [] },
    }
    const res = validateSummary(summary, 500, 1, 10_000)
    expect(res.ok).toBe(false)
    expect(res.fields).toContain("progress")
  })

  it("#13c stashSamples ignores deleted sessions", async () => {
    const storage = createMemoryStorage()
    const sid = "ses_deleted_r2"
    markSessionDeleted(sid)
    stashSamples(storage, sid, [{ messageID: "m1", at: 1, input: 10, output: 0, cached: 5, hitRate: 50 }])
    await flushAllCacheHistorySamples(storage)
    expect(storage.values.size).toBe(0)
  })

  it("#13f forEachScannedEntry stops if next cursor repeats after", async () => {
    let calls = 0
    await forEachScannedEntry(
      {
        scan: () => {
          calls += 1
          if (calls > 5) return Promise.reject(new Error("infinite loop"))
          return Promise.resolve({ entries: [{ key: "a", value: 1 }], next: "cursor-1" })
        },
      },
      "",
      () => undefined,
    )
    expect(calls).toBe(2)
  })

  it("#13g errorText handles circular objects without throwing", () => {
    const obj: Record<string, unknown> = {}
    obj["self"] = obj
    expect(() => errorText(obj)).not.toThrow()
  })

  it("#13h sanitizeLimitInput preserves decimal point in '1.5m'", () => {
    expect(sanitizeLimitInput("1.5m")).toBe("1.5m")
    expect(sanitizeLimitInput("1.5.2m")).toBe("1.52m")
  })

  it("#13i sliceCodePoints clamps negative startCp", () => {
    expect(sliceCodePoints("abcdef", -2, 3)).toEqual({ text: "abc", truncated: true })
  })

  it("#13j diffLines uses rightOffset for right line numbers", () => {
    const rows = diffLines("alpha\nbeta\ngamma", "pre1\npre2\nalpha\nbeta\ngamma")
    const alphaRow = rows.find((r) => r.left?.text === "alpha" && r.right?.text === "alpha")
    expect(alphaRow?.left?.no).toBe(1)
    expect(alphaRow?.right?.no).toBe(3)
  })

  it("#13k cacheDropsEqual compares all fields, not just messageID/at/dropPp", () => {
    const base: CacheDrop = {
      messageID: "m1",
      at: 100,
      prevMessageID: "m0",
      prompt: 100,
      hit: 10,
      hitRate: 10,
      prevPrompt: 100,
      prevHit: 90,
      prevHitRate: 90,
      dropPp: 80,
      cause: "system",
      breakPoint: { segment: "system", offset: 0, before: "a", after: "b" },
    }
    const changed: CacheDrop = { ...base, cause: "tools" }
    expect(cacheDropsEqual([base], [changed])).toBe(false)
  })
})
