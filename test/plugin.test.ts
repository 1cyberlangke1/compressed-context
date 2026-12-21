import {mkdirSync, mkdtempSync, writeFileSync, rmSync} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { afterEach, describe, expect, it, vi } from "vitest"

import plugin from "../src/index.ts"
import {
  flushAllCacheHistorySamples,
  loadCacheHistoryLight,
} from "../src/compression/cache-history.ts"
import {
  exactScaleKey,
  modelScaleKey,
} from "../src/compression/estimate-scale.ts"
import { parseStats, STATS_KEY } from "../src/shared/stats.ts"
import { estimateContext, totalCategories } from "../src/shared/tokens.ts"


const trackedTempDirs: string[] = []
function trackTempDir(dir: string): string {
  trackedTempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (trackedTempDirs.length > 0) {
    const dir = trackedTempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})
interface RecordedHook {
  readonly name: string
  readonly callback: (input: unknown) => void | Promise<void>
}

interface UpdateInput {
  readonly sessionID: string
  readonly metadata?: Record<string, unknown>
}

/**
 * 输入：无。
 * 输出：覆盖 setup 所需域的最小假 ctx。
 * 预期：不需要真实 OpenCode 宿主即可跑完注册流程。
 */
function createFakeContext(
  options: {
    readonly directory?: string
    readonly parentID?: string
    readonly storage?: Plugin.Context["storage"]
    readonly subscribe?: () => AsyncIterable<unknown>
  } = {},
) {
  const hooks: RecordedHook[] = []
  const updates: UpdateInput[] = []
  const tools: string[] = []
  const directory = options.directory ?? tmpdir()
  let disposed = false
  let metadata: Record<string, unknown> = { keep: "yes" }

  const ctx = {
    storage: options.storage ?? {
      get: () => Promise.resolve(undefined),
      set: () => Promise.resolve(),
      remove: () => Promise.resolve(),
      scan: () => Promise.resolve({ entries: [] }),
    },
    location: { directory },
    tool: {
      transform: (fn: (editor: { add: (tool: { name: string }) => void }) => void) => {
        fn({ add: (tool) => tools.push(tool.name) })
        return Promise.resolve({ dispose: () => Promise.resolve() })
      },
      reload: () => Promise.resolve(),
    },
    rpc: {
      register: () => Promise.resolve({ dispose: () => Promise.resolve() }),
    },
    event: {
      subscribe: () =>
        options.subscribe?.() ??
        (async function* empty() {
          // no events in tests
        })(),
    },
    model: {
      list: () => Promise.resolve({ data: [] }),
    },
    generate: {
      text: () => Promise.resolve({ text: "" }),
    },
    session: {
      hook: (name: string, callback: (input: unknown) => void | Promise<void>) => {
        hooks.push({ name, callback })
        return Promise.resolve({
          dispose: () => {
            disposed = true
            return Promise.resolve()
          },
        })
      },
      get: () =>
        Promise.resolve({
          metadata,
          location: { directory },
          model: { providerID: "provider", id: "model" },
          ...(options.parentID === undefined ? {} : { parentID: options.parentID }),
        }),
      update: (input: UpdateInput) => {
        updates.push(input)
        if (input.metadata !== undefined) metadata = input.metadata
        return Promise.resolve()
      },
      compact: () => Promise.resolve(),
      context: () => Promise.resolve([]),
    },
  }

  return { ctx: ctx as unknown as Plugin.Context, hooks, updates, tools, wasDisposed: () => disposed }
}

const emptyContext = {
  sessionID: "ses_test",
  system: [],
  tools: {},
  messages: [],
  model: { providerID: "provider", id: "model" },
}

/** 输入：无；输出：可手动推送事件的异步订阅流。预期：推送一条即按序让订阅体 yield 一条。 */
function createEventQueue(): {
  readonly subscribe: () => AsyncIterable<unknown>
  readonly push: (event: unknown) => void
} {
  const pending: unknown[] = []
  let wake: (() => void) | undefined
  return {
    subscribe: () => ({
      async *[Symbol.asyncIterator]() {
        for (;;) {
          if (pending.length === 0) {
            await new Promise<void>((resolve) => {
              wake = resolve
            })
          }
          const next = pending.shift()
          if (next !== undefined) yield next
        }
      },
    }),
    push: (event) => {
      pending.push(event)
      const resolve = wake
      wake = undefined
      resolve?.()
    },
  }
}

describe("服务端插件入口", () => {
  it("setup 注册 context / compaction / generate 钩子与 compress / decompress 工具", async () => {
    const { ctx, hooks, tools } = createFakeContext()

    await plugin.setup(ctx)

    // http 钩子按 cacheDropsEnabled 懒注册：默认关闭时不应给每次模型请求增加克隆开销。
    expect(hooks.map((hook) => hook.name)).toEqual(["context", "compaction", "generate"])
    expect(tools).toEqual(["compress", "search_context"])
  })

  it("context 钩子按有界自适应倍率缩放本地分类估算", async () => {
    const data = new Map<string, unknown>()
    const storage = {
      get: (key: string) => Promise.resolve(data.get(key)),
      set: (key: string, value: unknown) => {
        data.set(key, value)
        return Promise.resolve()
      },
      remove: (key: string) => {
        data.delete(key)
        return Promise.resolve()
      },
      scan: () => Promise.resolve({ entries: [] }),
    } as unknown as Plugin.Context["storage"]
    const { ctx, hooks, updates } = createFakeContext({ storage })
    await plugin.setup(ctx)
    const contextHook = hooks.find((hook) => hook.name === "context")?.callback
    expect(contextHook).toBeDefined()
    const sessionID = "ses_estimate_scale_flow"
    const messages = [{ role: "user", content: [{ type: "text", text: "x".repeat(4_000) }] }]
    const event = { ...emptyContext, sessionID, messages }
    const local = estimateContext({ system: [], tools: {}, messages })
    data.set(exactScaleKey(event.model), { version: 1, factor: 1.5, samples: 1, updatedAt: 1 })
    await contextHook?.(event)
    const stats = parseStats(updates.at(-1)?.metadata?.[STATS_KEY])
    expect(stats?.estimatedTotal).toBe(Math.round(totalCategories(local.categories) * 1.5))
    expect(
      stats === undefined ? 0 : stats.system + stats.tools + stats.tool + stats.text + stats.recent + stats.summaries + stats.media,
    ).toBe(stats?.estimatedTotal)
  })

  it("开启缓存突变后，http 钩子会把非主请求的 usage 落进 storage", async () => {
    const directory = trackTempDir(mkdtempSync(join(tmpdir(), "cc-hooks-")))
    mkdirSync(join(directory, ".opencode"), { recursive: true })
    writeFileSync(join(directory, ".opencode", "compressed-context.json"), JSON.stringify({ cacheDropsEnabled: true }))
    const data = new Map<string, unknown>()
    const storage = {
      get: (key: string) => Promise.resolve(data.get(key)),
      set: (key: string, value: unknown) => {
        data.set(key, value)
        return Promise.resolve()
      },
      remove: (key: string) => {
        data.delete(key)
        return Promise.resolve()
      },
      scan: () => Promise.resolve({ entries: [] }),
    } as unknown as Plugin.Context["storage"]
    const { ctx, hooks } = createFakeContext({ directory, storage })
    await plugin.setup(ctx)

    const requestHook = hooks.find((hook) => hook.name === "http.request")
    const responseHook = hooks.find((hook) => hook.name === "http.response")
    expect(requestHook).toBeDefined()
    expect(responseHook).toBeDefined()

    await requestHook?.callback({
      sessionID: "ses_test",
      kind: "generate",
      request: new Request("http://localhost/generate", {
        method: "POST",
        body: JSON.stringify({ system: "S", messages: [{ role: "user", content: "hi" }] }),
      }),
    })
    await responseHook?.callback({
      sessionID: "ses_test",
      kind: "generate",
      model: { providerID: "p", id: "m" },
      response: new Response(
        'data: {"usage":{"input_tokens":10,"cache_read_input_tokens":90,"output_tokens":5}}',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    })

    // 写入先合并进内存缓冲：读路径立刻可见，但不该每个 step 都落盘。
    await vi.waitFor(async () => {
      const light = await loadCacheHistoryLight(storage, "ses_test")
      expect(light.samples).toHaveLength(1)
    })
    expect(data.get("cache:samples:ses_test")).toBeUndefined()
    await flushAllCacheHistorySamples(storage)
    const samples = data.get("cache:samples:ses_test") as readonly {
      readonly input: number
      readonly cached: number
      readonly hitRate: number
    }[]
    expect(samples).toHaveLength(1)
    expect(samples[0]).toMatchObject({ input: 100, cached: 90, hitRate: 90 })
  })

  it("context 钩子把统计合并进 session metadata", async () => {
    const { ctx, hooks, updates } = createFakeContext()
    await plugin.setup(ctx)

    await hooks[0]?.callback(emptyContext)

    await vi.waitFor(() => {
      expect(updates).toHaveLength(1)
    })
    expect(updates[0]?.sessionID).toBe("ses_test")
    expect(updates[0]?.metadata?.["keep"]).toBe("yes")
    expect(updates[0]?.metadata?.[STATS_KEY]).toMatchObject({ estimatedTotal: 0 })
  })

  it("统计没变化时不再重复写入", async () => {
    const { ctx, hooks, updates } = createFakeContext()
    await plugin.setup(ctx)

    await hooks[0]?.callback(emptyContext)
    await hooks[0]?.callback(emptyContext)

    await vi.waitFor(() => {
      expect(updates).toHaveLength(1)
    })
  })

  it("context 钩子对子代理隐藏 compress / decompress", async () => {
    const { ctx, hooks } = createFakeContext({ parentID: "ses_parent" })
    await plugin.setup(ctx)

    const tools: Record<string, unknown> = { compress: {}, search_context: {}, read: {} }
    await hooks[0]?.callback({ ...emptyContext, tools })

    expect(Object.keys(tools)).toEqual(["read"])
  })

  it("generate 钩子对子代理隐藏压缩工具", async () => {
    const { ctx, hooks } = createFakeContext({ parentID: "ses_parent" })
    await plugin.setup(ctx)

    const tools: Record<string, unknown> = { compress: {}, search_context: {}, read: {} }
    await hooks[2]?.callback({ ...emptyContext, tools })

    expect(Object.keys(tools)).toEqual(["read"])
  })

  it("开关关闭时在 context 钩子里隐藏对应工具", async () => {
    const directory = trackTempDir(mkdtempSync(join(tmpdir(), "cc-plugin-config-")))
    mkdirSync(join(directory, ".opencode"), { recursive: true })
    writeFileSync(
      join(directory, ".opencode", "compressed-context.json"),
      JSON.stringify({ enableCompressTool: false }),
      "utf8",
    )
    const { ctx, hooks } = createFakeContext({ directory })
    await plugin.setup(ctx)

    const tools: Record<string, unknown> = { compress: {}, decompress: {} }
    await hooks[0]?.callback({ ...emptyContext, tools })

    expect(Object.keys(tools)).toEqual(["decompress"])
  })

  it("step.ended 在等待异步记录前就取走本请求 pending，下一条 context 不会串配", async () => {
    const events = createEventQueue()
    const data = new Map<string, unknown>()
    let releaseBlocked: (() => void) | undefined
    let signalBlocked: (() => void) | undefined
    let blockCacheRead = false
    const blockedStarted = new Promise<void>((resolve) => {
      signalBlocked = resolve
    })
    const storage = {
      get: async (key: string) => {
        if (blockCacheRead && key.startsWith("cache:samples:")) {
          blockCacheRead = false
          signalBlocked?.()
          await new Promise<void>((resolve) => {
            releaseBlocked = resolve
          })
        }
        return data.get(key)
      },
      set: (key: string, value: unknown) => {
        data.set(key, value)
        return Promise.resolve()
      },
      remove: (key: string) => {
        data.delete(key)
        return Promise.resolve()
      },
      scan: () => Promise.resolve({ entries: [] }),
    } as unknown as Plugin.Context["storage"]
    const { ctx, hooks, updates } = createFakeContext({ storage, subscribe: events.subscribe })
    const cleanup = await plugin.setup(ctx)
    const contextHook = hooks.find((hook) => hook.name === "context")?.callback
    expect(contextHook).toBeDefined()

    const sessionID = "ses_pair"
    await contextHook?.({
      ...emptyContext,
      sessionID,
      messages: [{ role: "user", content: [{ type: "text", text: "a".repeat(20_000) }] }],
    })
    const estimateA = parseStats(updates.at(-1)?.metadata?.[STATS_KEY])?.estimatedTotal
    expect(estimateA).toBeGreaterThan(0)

    blockCacheRead = true
    events.push({
      type: "session.step.ended",
      data: {
        sessionID,
        assistantMessageID: "m1",
        tokens: { input: 3_500, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    })
    await blockedStarted
    // 上一步 step.ended 正卡在写缓存历史；此时下一请求的 context 钩子已覆盖同一个 pending 槽位。
    await contextHook?.({
      ...emptyContext,
      sessionID,
      messages: [{ role: "user", content: [{ type: "text", text: "b".repeat(40_000) }] }],
    })
    const estimateB = parseStats(updates.at(-1)?.metadata?.[STATS_KEY])?.estimatedTotal
    expect(estimateB).toBeGreaterThan(estimateA ?? 0)

    releaseBlocked?.()
    // 借 session.moved 触发无损 flush，同时保留尚未收到 m2 的 estimateB pending 快照。
    events.push({ type: "session.moved", data: { sessionID, location: ctx.location } })
    await vi.waitFor(() => {
      expect(parseStats(updates.at(-1)?.metadata?.[STATS_KEY])?.lastReal).toBe(3_500)
    })

    events.push({
      type: "session.step.ended",
      data: {
        sessionID,
        assistantMessageID: "m2",
        tokens: { input: 7_000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    })
    events.push({ type: "session.execution.succeeded", data: { sessionID } })
    await vi.waitFor(() => {
      const stats = parseStats(updates.at(-1)?.metadata?.[STATS_KEY])
      expect(stats?.lastEstimate).toBe(estimateB)
      expect(stats?.lastReal).toBe(7_000)
    })
    await vi.waitFor(() => {
      const scale = data.get(modelScaleKey({ providerID: "provider", id: "model" })) as
        | { readonly factor?: number }
        | undefined
      expect(scale?.factor ?? 0).toBeGreaterThan(1)
    })
    await cleanup?.()
  })

  it("清理函数会注销注册", async () => {
    const { ctx, wasDisposed } = createFakeContext()

    const cleanup = await plugin.setup(ctx)
    await cleanup?.()

    expect(wasDisposed()).toBe(true)
  })
})
