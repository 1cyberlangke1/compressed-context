import { Readable } from "node:stream"
import { describe, expect, test } from "vitest"

import { deleteCacheHistoryForSession, saveCacheHistory } from "../src/compression/cache-history-io.ts"
import { cacheDropBodiesKey, cacheDropsKey } from "../src/compression/cache-history-keys.ts"
import { markSessionDeleted } from "../src/compression/deleted-sessions.ts"
import type { StorageLike } from "../src/compression/state.ts"
import { registerCompressTool } from "../src/compression/tool.ts"
import { startUpdate } from "../src/shared/update.ts"

describe("round-9 regressions", () => {
  test("deleteCacheHistoryForSession serializes on cacheChains so in-flight saveCacheHistory cannot resurrect keys", async () => {
    const sid = `ses_r9_delete_race_${String(Date.now())}`
    const kv = new Map<string, unknown>()
    let releaseBodyWrite: (() => void) | undefined
    let bodyWriteStarted: (() => void) | undefined
    const bodyWriteEntered = new Promise<void>((resolve) => {
      bodyWriteStarted = resolve
    })

    const storage: StorageLike = {
      get: (key) => Promise.resolve(kv.get(key) as never),
      async set(key, value) {
        if (key === cacheDropBodiesKey(sid, "m1")) {
          bodyWriteStarted?.()
          await new Promise<void>((resolve) => {
            releaseBodyWrite = resolve
          })
        }
        kv.set(key, value)
      },
      remove: (key) => {
        kv.delete(key)
        return Promise.resolve()
      },
    }

    const inFlightSave = saveCacheHistory(storage, sid, {
      v: 2,
      samples: [{ at: 1, input: 100, cached: 50, turn: 1 }] as never,
      drops: [
        {
          at: 1,
          messageID: "m1",
          beforeRate: 80,
          afterRate: 20,
          dropPp: 60,
          bodies: { body: "new", previousBody: "old" },
        },
      ] as never,
    })

    await bodyWriteEntered
    markSessionDeleted(sid)
    const delPromise = deleteCacheHistoryForSession(storage, sid)
    releaseBodyWrite?.()
    await Promise.all([inFlightSave, delPromise])

    expect(kv.has(cacheDropsKey(sid))).toBe(false)
    expect(kv.has(cacheDropBodiesKey(sid, "m1"))).toBe(false)
  })

  test("registerCompressTool in json format does not emit bogus babel diagnostics", async () => {
    let registered: { execute: (args: unknown, ctx: { sessionID: string }) => Promise<{ content: string }> } | undefined
    const kv = new Map<string, unknown>()
    kv.set("settings:v1", { summaryFormat: "json", enableCompressTool: true })
    const longText = "a".repeat(6000)
    const fakeCtx = {
      storage: {
        get: (key: string) => Promise.resolve(kv.get(key)),
        set: (key: string, val: unknown) => {
          kv.set(key, val)
          return Promise.resolve()
        },
        remove: (key: string) => {
          kv.delete(key)
          return Promise.resolve()
        },
      },
      session: {
        get: () => Promise.resolve({ data: { id: "ses_r9_json" } }),
        context: () =>
          Promise.resolve([
            { type: "user", id: "m1", text: longText },
            { type: "user", id: "m2", text: "next" },
          ]),
      },
      tool: {
        transform: (fn: (tools: { add: (def: NonNullable<typeof registered>) => void }) => void) => {
          fn({
            add: (def) => {
              registered = def
            },
          })
          return Promise.resolve({ dispose: () => undefined })
        },
      },
    } as never

    await registerCompressTool(fakeCtx)
    expect(registered).toBeDefined()
    const tool = registered
    if (tool === undefined) throw new Error("tool not registered")

    const out1 = await tool.execute(null, { sessionID: "ses_r9_json_1" })
    expect(out1.content).not.toContain("SUMMARY_SHAPE")
    expect(out1.content).not.toContain("a 'json' string")
    expect(out1.content).toContain("INVALID_SUMMARY")

    const out2 = await tool.execute(42, { sessionID: "ses_r9_json_2" })
    expect(out2.content).not.toContain("BABEL_HEADER")
    expect(out2.content).toContain("INVALID_SUMMARY")
  })

  test("startUpdate cleanProgressLine does not split UTF-16 surrogate pairs at index 237", async () => {
    const lines: string[] = []
    const payload = "a".repeat(236) + "🚀".repeat(5)
    await startUpdate({
      onProgress: (line) => lines.push(line),
      spawn: () => {
        const stdout = Readable.from([Buffer.from(payload + "\n")])
        return {
          stdout,
          stderr: null,
          onError: () => undefined,
          onClose(cb) {
            stdout.on("end", () => {
              cb(0)
            })
          },
        }
      },
    })

    const first = lines[0]
    expect(first).toBeDefined()
    if (first === undefined) throw new Error("missing progress line")
    expect(first.endsWith("...")).toBe(true)
    expect((first as string & { isWellFormed(): boolean }).isWellFormed()).toBe(true)
  })
})
