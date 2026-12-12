import type { Plugin } from "@opencode/plugin"
import type { Schema } from "effect"
import { afterEach, describe, expect, it } from "vitest"

import {
  cacheHistoryKey,
  cacheSamplesKey,
  type CacheMessage,
  type CacheSample,
} from "../src/shared/cache.ts"
import type { CacheDrop } from "../src/shared/cache-drops.ts"
import {
  cacheDropBodiesKey,
  cacheDropsKey,
  flushCacheHistorySamples,
  forgetCacheHistorySession,
  loadCacheHistory,
  loadCacheHistoryLight,
  migrateLegacyCacheHistory,
  recordCacheHistory,
  saveCacheHistory,
} from "../src/compression/cache-history.ts"
import { clearDeletedSessions, markSessionDeleted } from "../src/compression/deleted-sessions.ts"
import type { StorageLike } from "../src/compression/state.ts"

/** 输入：无；输出：内存 storage 替身。 */
function createStorage(): StorageLike & { readonly data: Map<string, unknown> } {
  const data = new Map<string, unknown>()
  return {
    data,
    get(key) {
      return Promise.resolve(data.get(key) as Schema.Json | undefined)
    },
    set(key, value) {
      data.set(key, value)
      return Promise.resolve()
    },
    remove(key) {
      data.delete(key)
      return Promise.resolve()
    },
  }
}

/**
 * 输入：无。
 * 输出：额外统计 `cache:drop-bodies:` 写入次数与字节数的 storage 替身。
 * 预期：报文键以 `cache:drop-bodies:` 开头，元数据键是 `cache:drops:`。
 */
function createCountingStorage(): StorageLike & {
  readonly data: Map<string, unknown>
  readonly bodySets: { count: number; bytes: number }
} {
  const base = createStorage()
  const bodySets = { count: 0, bytes: 0 }
  return {
    data: base.data,
    bodySets,
    get: (key) => base.get(key),
    set: (key, value) => {
      if (key.startsWith("cache:drop-bodies:")) {
        bodySets.count += 1
        bodySets.bytes += JSON.stringify(value).length
      }
      return base.set(key, value)
    },
    remove: (key) => base.remove(key),
  }
}

/** 输入：id + 时间；输出：合法样本。 */
function sample(id: string, at: number): CacheSample {
  return { messageID: id, at, input: 100, output: 10, cached: 80, hitRate: 80 }
}

/** 输入：id + 时间；输出：合法缓存突变记录。 */
function dropRecord(id: string, at: number): CacheDrop {
  return {
    messageID: id,
    at,
    prevMessageID: `prev-${id}`,
    prompt: 100,
    hit: 10,
    hitRate: 10,
    prevPrompt: 100,
    prevHit: 90,
    prevHitRate: 90,
    dropPp: 80,
    cause: "history",
  }
}

/** 输入：id + 时间；输出：带 usage 的 assistant 消息。 */
function message(id: string, at: number): CacheMessage {
  return {
    id,
    type: "assistant",
    time: { created: at },
    tokens: { input: 20, output: 5, reasoning: 0, cache: { read: 70, write: 10 } },
  }
}

/** 输入：消息表 + storage；输出：最小插件上下文替身。 */
function createContext(
  messages: ReadonlyMap<string, readonly CacheMessage[]>,
  storage: StorageLike,
): Plugin.Context {
  return {
    storage,
    session: {
      context: ({ sessionID }: { sessionID: string }) =>
        Promise.resolve(messages.get(sessionID) ?? []),
    },
  } as unknown as Plugin.Context
}

afterEach(() => {
  clearDeletedSessions()
})

describe("loadCacheHistory / saveCacheHistory", () => {
  it("迁移旧内联 drops 时完整保留样本、元数据和报文，不截断", async () => {
    const storage = createStorage()
    const body = "BODY".repeat(50_000)
    const legacyDrop: CacheDrop = {
      ...dropRecord("d1", 2),
      bodies: { body, previousBody: `PREV${body}` },
    }
    storage.data.set(cacheHistoryKey("ses_legacy"), {
      v: 2,
      samples: [sample("m1", 1)],
      drops: [legacyDrop],
    })

    await migrateLegacyCacheHistory(storage, "ses_legacy")

    expect(storage.data.has(cacheHistoryKey("ses_legacy"))).toBe(false)
    expect(storage.data.get(cacheSamplesKey("ses_legacy"))).toEqual([sample("m1", 1)])
    const metas = storage.data.get(cacheDropsKey("ses_legacy")) as readonly CacheDrop[]
    expect(metas).toHaveLength(1)
    expect(metas[0]?.bodies).toBeUndefined()
    expect(storage.data.get(cacheDropBodiesKey("ses_legacy", "d1"))).toEqual({
      body,
      previousBody: `PREV${body}`,
    })

    const loaded = await loadCacheHistory(storage, "ses_legacy")
    expect(loaded.samples).toEqual([sample("m1", 1)])
    expect(loaded.drops[0]?.bodies?.body).toBe(body)
    expect(loaded.drops[0]?.bodies?.previousBody).toBe(`PREV${body}`)
  })

  it("写入后能读回，缺失会话是空历史", async () => {
    const storage = createStorage()
    await saveCacheHistory(storage, "ses_a", { v: 2, samples: [sample("m1", 10)], drops: [] })
    expect((await loadCacheHistory(storage, "ses_a")).samples).toEqual([sample("m1", 10)])
    expect((await loadCacheHistory(storage, "ses_b")).samples).toEqual([])
  })

  it("不同会话的历史互相隔离", async () => {
    const storage = createStorage()
    await saveCacheHistory(storage, "ses_a", { v: 2, samples: [sample("a1", 10), sample("a2", 20)], drops: [] })
    await saveCacheHistory(storage, "ses_b", { v: 2, samples: [sample("b1", 30)], drops: [] })
    expect((await loadCacheHistory(storage, "ses_a")).samples.map((item) => item.messageID)).toEqual([
      "a1",
      "a2",
    ])
    expect((await loadCacheHistory(storage, "ses_b")).samples.map((item) => item.messageID)).toEqual([
      "b1",
    ])
  })

  it("v1 数据读入后补空 drops，写成 v2", async () => {
    const storage = createStorage()
    await storage.set("cache:history:ses_a", { v: 1, samples: [sample("m1", 10)] } as unknown as Schema.Json)
    const history = await loadCacheHistory(storage, "ses_a")
    expect(history.v).toBe(2)
    expect(history.drops).toEqual([])
  })

  it("不同会话的突变记录互相隔离", async () => {
    const storage = createStorage()
    const dropA = dropRecord("a1", 1)
    const dropB = dropRecord("b1", 2)
    await saveCacheHistory(storage, "ses_a", { v: 2, samples: [sample("a1", 10)], drops: [dropA] })
    await saveCacheHistory(storage, "ses_b", { v: 2, samples: [sample("b1", 20)], drops: [dropB] })
    expect((await loadCacheHistory(storage, "ses_a")).drops).toEqual([dropA])
    expect((await loadCacheHistory(storage, "ses_b")).drops).toEqual([dropB])
  })
})

describe("recordCacheHistory", () => {
  it("把当前上下文里的 assistant usage 追加进对应会话", async () => {
    const storage = createStorage()
    const ctx = createContext(
      new Map([["ses_a", [message("m1", 10), message("m2", 20)]]]),
      storage,
    )
    await recordCacheHistory(ctx, "ses_a")
    const history = await loadCacheHistory(storage, "ses_a")
    expect(history.samples).toHaveLength(2)
    expect(history.samples.map((item) => item.messageID)).toEqual(["m1", "m2"])
    expect(history.samples[0]?.hitRate).toBe(70)
  })

  it("重复记录同一批消息不会重复追加", async () => {
    const storage = createStorage()
    const ctx = createContext(new Map([["ses_a", [message("m1", 10)]]]), storage)
    await recordCacheHistory(ctx, "ses_a")
    await recordCacheHistory(ctx, "ses_a")
    expect((await loadCacheHistory(storage, "ses_a")).samples).toHaveLength(1)
  })

  it("超过 10 条只保留最新 10 条", async () => {
    const storage = createStorage()
    const messages = Array.from({ length: 15 }, (_, index) => message(`m${index.toString()}`, index))
    const ctx = createContext(new Map([["ses_a", messages]]), storage)
    await recordCacheHistory(ctx, "ses_a")
    const history = await loadCacheHistory(storage, "ses_a")
    expect(history.samples).toHaveLength(10)
    expect(history.samples[0]?.messageID).toBe("m5")
    expect(history.samples.at(-1)?.messageID).toBe("m14")
  })

  it("不会把别的会话的消息写进来", async () => {
    const storage = createStorage()
    const ctx = createContext(
      new Map([
        ["ses_a", [message("a1", 10)]],
        ["ses_b", [message("b1", 20)]],
      ]),
      storage,
    )
    await recordCacheHistory(ctx, "ses_a")
    await recordCacheHistory(ctx, "ses_b")
    expect((await loadCacheHistory(storage, "ses_a")).samples.map((item) => item.messageID)).toEqual([
      "a1",
    ])
    expect((await loadCacheHistory(storage, "ses_b")).samples.map((item) => item.messageID)).toEqual([
      "b1",
    ])
  })

  it("删除后迟到的 recordCacheHistory 不复活缓存 key", async () => {
    const storage = createStorage()
    const ctx = createContext(new Map([["ses_a", [message("m1", 10)]]]), storage)
    markSessionDeleted("ses_a")

    await recordCacheHistory(ctx, "ses_a")

    expect(await storage.get(cacheHistoryKey("ses_a"))).toBeUndefined()
  })

  it("同目录另一会话的缓存历史不受墓碑影响", async () => {
    const storage = createStorage()
    const ctx = createContext(
      new Map([
        ["ses_a", [message("a1", 10)]],
        ["ses_b", [message("b1", 20)]],
      ]),
      storage,
    )
    markSessionDeleted("ses_a")

    await recordCacheHistory(ctx, "ses_b")

    expect((await loadCacheHistory(storage, "ses_b")).samples.map((item) => item.messageID)).toEqual([
      "b1",
    ])
    expect(await storage.get(cacheHistoryKey("ses_a"))).toBeUndefined()
  })
})

describe("样本写合并", () => {
  it("record 后读路径立即可见，flush 前不落盘", async () => {
    const storage = createStorage()
    const ctx = createContext(new Map([["ses_buf", [message("m1", 10)]]]), storage)

    await recordCacheHistory(ctx, "ses_buf")

    expect(storage.data.has(cacheSamplesKey("ses_buf"))).toBe(false)
    const light = await loadCacheHistoryLight(storage, "ses_buf")
    expect(light.samples.map((item) => item.messageID)).toEqual(["m1"])

    await flushCacheHistorySamples(storage, "ses_buf")
    expect(storage.data.get(cacheSamplesKey("ses_buf"))).toEqual(light.samples)
  })

  it("多次 record 只产生一次写盘", async () => {
    const storage = createStorage()
    let sets = 0
    const counting: StorageLike = {
      get: (key) => storage.get(key),
      set: (key, value) => {
        sets += 1
        return storage.set(key, value)
      },
      remove: (key) => storage.remove(key),
    }
    const messages = new Map([
      ["ses_buf", [message("m1", 10), message("m2", 20)]],
    ])
    const ctx = createContext(messages, counting)

    await recordCacheHistory(ctx, "ses_buf")
    messages.set("ses_buf", [message("m1", 10), message("m2", 20), message("m3", 30)])
    await recordCacheHistory(ctx, "ses_buf")
    expect(sets).toBe(0)

    await flushCacheHistorySamples(counting, "ses_buf")
    expect(sets).toBe(1)
    expect(
      (await loadCacheHistory(counting, "ses_buf")).samples.map((item) => item.messageID),
    ).toEqual(["m1", "m2", "m3"])
  })

  it("flush 与磁盘上的旧样本合并，不丢已有记录", async () => {
    const storage = createStorage()
    await storage.set(cacheSamplesKey("ses_buf"), [sample("disk", 1)] as unknown as Schema.Json)
    const ctx = createContext(new Map([["ses_buf", [message("m_new", 10)]]]), storage)

    await recordCacheHistory(ctx, "ses_buf")
    await flushCacheHistorySamples(storage, "ses_buf")

    expect(
      (await loadCacheHistory(storage, "ses_buf")).samples.map((item) => item.messageID),
    ).toEqual(["disk", "m_new"])
  })

  it("forgetCacheHistorySession 丢弃内存样本，之后的 flush 不再写盘", async () => {
    const storage = createStorage()
    const ctx = createContext(new Map([["ses_buf", [message("m1", 10)]]]), storage)

    await recordCacheHistory(ctx, "ses_buf")
    forgetCacheHistorySession(storage, "ses_buf")
    await flushCacheHistorySamples(storage, "ses_buf")

    expect(storage.data.has(cacheSamplesKey("ses_buf"))).toBe(false)
  })
})

describe("saveCacheHistory 报文增量写", () => {
  /** 输入：id + 时间 + 完整报文；输出：带内联 bodies 的突变记录。 */
  function dropWithBodies(id: string, at: number, body: string): CacheDrop {
    return { ...dropRecord(id, at), bodies: { body, previousBody: `PREV-${body}` } }
  }

  it("重复保存同一批突变不再重写已有报文", async () => {
    const storage = createCountingStorage()
    const longBody = "B".repeat(120_000)
    const history = { v: 2 as const, samples: [sample("m1", 1)], drops: [dropWithBodies("d1", 1, longBody)] }

    await saveCacheHistory(storage, "ses_split", history)
    expect(storage.bodySets.count).toBe(1)
    expect(storage.data.get(cacheDropBodiesKey("ses_split", "d1"))).toEqual({
      body: longBody,
      previousBody: `PREV-${longBody}`,
    })

    storage.bodySets.count = 0
    storage.bodySets.bytes = 0
    await saveCacheHistory(storage, "ses_split", history)
    // 已有 messageID 的报文不再重写；元数据与样本仍会刷新。
    expect(storage.bodySets.count).toBe(0)
    expect(storage.data.get(cacheDropBodiesKey("ses_split", "d1"))).toEqual({
      body: longBody,
      previousBody: `PREV-${longBody}`,
    })
    const metas = storage.data.get(cacheDropsKey("ses_split")) as readonly CacheDrop[]
    expect(metas[0]?.bodies).toBeUndefined()
  })

  it("新增突变只补写新增 messageID 的报文，旧报文保持完整", async () => {
    const storage = createCountingStorage()
    const bodyA = "A".repeat(90_000)
    const bodyB = "C".repeat(110_000)
    await saveCacheHistory(storage, "ses_split", {
      v: 2,
      samples: [],
      drops: [dropWithBodies("d1", 1, bodyA)],
    })

    storage.bodySets.count = 0
    storage.bodySets.bytes = 0
    await saveCacheHistory(storage, "ses_split", {
      v: 2,
      samples: [],
      drops: [dropWithBodies("d1", 1, bodyA), dropWithBodies("d2", 2, bodyB)],
    })

    expect(storage.bodySets.count).toBe(1)
    expect(storage.data.get(cacheDropBodiesKey("ses_split", "d1"))).toEqual({
      body: bodyA,
      previousBody: `PREV-${bodyA}`,
    })
    expect(storage.data.get(cacheDropBodiesKey("ses_split", "d2"))).toEqual({
      body: bodyB,
      previousBody: `PREV-${bodyB}`,
    })
  })

  it("保存时被移除的突变仍会清掉对应报文键", async () => {
    const storage = createCountingStorage()
    await saveCacheHistory(storage, "ses_split", {
      v: 2,
      samples: [],
      drops: [dropWithBodies("d1", 1, "A".repeat(10)), dropWithBodies("d2", 2, "B".repeat(10))],
    })

    await saveCacheHistory(storage, "ses_split", {
      v: 2,
      samples: [],
      drops: [dropWithBodies("d2", 2, "B".repeat(10))],
    })

    expect(storage.data.has(cacheDropBodiesKey("ses_split", "d1"))).toBe(false)
    expect(storage.data.get(cacheDropBodiesKey("ses_split", "d2"))).toEqual({
      body: "B".repeat(10),
      previousBody: `PREV-${"B".repeat(10)}`,
    })
  })

  it("samples 与 drops 独立写入并行启动", async () => {
    const base = createStorage()
    let releaseSamples: () => void = () => undefined
    let releaseDrops: () => void = () => undefined
    const samplesStarted = new Promise<void>((resolve) => {
      releaseSamples = resolve
    })
    const dropsStarted = new Promise<void>((resolve) => {
      releaseDrops = resolve
    })
    const gated: StorageLike = {
      get: (key) => base.get(key),
      set: async (key, value) => {
        if (key.startsWith("cache:samples:")) {
          releaseSamples()
          await dropsStarted
        } else if (key.startsWith("cache:drops:")) {
          releaseDrops()
          await samplesStarted
        }
        return base.set(key, value)
      },
      remove: (key) => base.remove(key),
    }

    await saveCacheHistory(gated, "ses_split", {
      v: 2,
      samples: [sample("m1", 1)],
      drops: [dropRecord("d1", 1)],
    })

    expect(base.data.has(cacheSamplesKey("ses_split"))).toBe(true)
    expect(base.data.has(cacheDropsKey("ses_split"))).toBe(true)
  })
})
