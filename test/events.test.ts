import { afterEach, describe, expect, it } from "vitest"
import type { Plugin } from "@opencode/plugin"
import type { Schema } from "effect"

import { clearDeletedSessions, isSessionDeleted } from "../src/compression/deleted-sessions.ts"
import { HANDLED_EVENT_TYPES, hasBlockInLatestCompaction, isHandledEventType, startSessionEvents } from "../src/compression/events.ts"
import { flushCacheHistorySamples, recordCacheHistory } from "../src/compression/cache-history.ts"
import { stateStore } from "../src/compression/state-store.ts"
import { loadState, saveState, stateKey, type StorageLike } from "../src/compression/state.ts"
import { ownedSession, peekSessionSnapshot } from "../src/compression/session-ownership.ts"
import { modelScaleKey } from "../src/compression/estimate-scale.ts"
import { cacheHistoryKey } from "../src/shared/cache.ts"
import { estimateCategories } from "../src/shared/tokens.ts"

/** 测试里的会话 location：只写目录时等价于无 workspaceID。 */
type SessionLocation = string | { readonly directory: string; readonly workspaceID?: string | undefined }

/** 会话归属表；函数形式用于模拟 session.moved 后宿主查询结果的变化。 */
type SessionLookup =
  | Readonly<Record<string, SessionLocation | undefined>>
  | ((sessionID: string) => SessionLocation | undefined)

/** 输入：归属表条目 + 默认目录；输出：统一形状的 location。 */
function normalizeLocation(
  value: SessionLocation | undefined,
  fallback: string,
): { directory: string; workspaceID?: string | undefined } {
  if (value === undefined) return { directory: fallback }
  return typeof value === "string" ? { directory: value } : value
}

/**
 * 输入：要依次派发的事件列表 + 可选会话归属表 + 本实例 location。
 * 输出：只提供 event.subscribe 与 session.get 的假 ctx。
 * 预期：订阅体按顺序 yield 完即结束，避免测试挂住；
 *       会话默认属于本实例目录（configDirectories 未登记时用 /work）。
 */
function ctxWith(
  events: readonly unknown[],
  sessions: SessionLookup = {},
  directory = "/work",
  workspaceID?: string,
): Plugin.Context {
  return {
    location: { directory, ...(workspaceID === undefined ? {} : { workspaceID }) },
    storage: memoryStorage(),
    event: {
      subscribe: async function* () {
        for (const event of events) {
          await Promise.resolve()
          yield event
        }
      },
    },
    session: {
      get: ({ sessionID }: { sessionID: string }) => {
        const value = typeof sessions === "function" ? sessions(sessionID) : sessions[sessionID]
        return Promise.resolve({ sessionID, location: normalizeLocation(value, directory) })
      },
    },
  } as unknown as Plugin.Context
}

/** 输入：事件列表 + 回调装配；输出：等订阅把事件跑完的 Promise。 */
function run(events: readonly unknown[], collect: (value: unknown) => void, sessions?: Readonly<Record<string, string | undefined>>, count = 1): Promise<void> {
  return new Promise((resolve) => {
    let seen = 0
    startSessionEvents(ctxWith(events, sessions), {
      onStepEnded: (input) => {
        collect(input)
        seen += 1
        if (seen >= count) resolve()
      },
    })
  })
}

/** 输入：条件；输出：条件成立时 resolve，超过 1s 抛错。 */
async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("condition not met")
}

/** 输入：初始键值；输出：内存 storage 替身。 */
function memoryStorage(initial: Record<string, unknown> = {}): StorageLike {
  const values = new Map<string, Schema.Json>(Object.entries(initial) as [string, Schema.Json][])
  return {
    get: (key) => Promise.resolve(values.get(key)),
    set: (key, value) => {
      values.set(key, value)
      return Promise.resolve()
    },
    remove: (key) => {
      values.delete(key)
      return Promise.resolve()
    },
  }
}

/** 输入：会话 id + 消息 id；输出：一条合法 step.ended 事件；预期：只关心归属与回调顺序。 */
function stepEnded(sessionID: string, messageID: string): unknown {
  return {
    type: "session.step.ended",
    data: { sessionID, assistantMessageID: messageID, tokens: { input: 5 } },
  }
}

/**
 * 输入：事件列表 + 会话查询 + 本实例目录 + step 回调。
 * 输出：同会话 session.deleted 哨兵处理完毕的 Promise。
 * 预期：哨兵排在同会话队尾，同会话串行保证它 resolve 时前面的事件都已处理，
 *       负断言不再依赖固定毫秒数。
 */
function runUntilDeleted(
  events: readonly unknown[],
  sessions: SessionLookup,
  directory: string,
  onStepEnded: (input: { readonly messageID: string }) => void,
): Promise<void> {
  return new Promise((resolve) => {
    startSessionEvents(ctxWith(events, sessions, directory), {
      onStepEnded,
      onSessionDeleted: () => {
        resolve()
      },
    })
  })
}

afterEach(() => {
  clearDeletedSessions()
})

describe("会话事件订阅", () => {
  it("step.ended 的 usage 会被归一化后回调", async () => {
    const seen: unknown[] = []
    await run(
      [
        {
          type: "session.step.ended",
          data: {
            sessionID: "ses_x",
            assistantMessageID: "m1",
            tokens: { input: 5, cache: { read: 7 } },
          },
        },
      ],
      (value) => seen.push(value),
    )
    expect(seen).toEqual([
      {
        sessionID: "ses_x",
        messageID: "m1",
        tokens: { input: 5, output: 0, reasoning: 0, cache: { read: 7, write: 0 } },
      },
    ])
  })

  it("tokens 形状不对时跳过该事件，后续合法事件仍然回调", async () => {
    const seen: unknown[] = []
    await run(
      [
        { type: "session.step.ended", data: { sessionID: "ses_x", assistantMessageID: "m0", tokens: { cache: { read: 1 } } } },
        { type: "session.step.ended", data: { sessionID: "ses_y", assistantMessageID: "m1", tokens: { input: 3 } } },
      ],
      (value) => seen.push(value),
    )
    expect(seen).toHaveLength(1)
    expect((seen[0] as { sessionID: string }).sessionID).toBe("ses_y")
  })

  it("缺少 tokens 字段时不回调", async () => {
    let calls = 0
    const cancel = startSessionEvents(
      ctxWith([
        { type: "session.step.ended", data: { sessionID: "ses_x", assistantMessageID: "m1" } },
        { type: "session.unknown", data: { sessionID: "ses_x" } },
      ]),
      {
        onStepEnded: () => {
          calls += 1
        },
      },
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    cancel()
    expect(calls).toBe(0)
  })

  it("缺少 messageID 的 step.ended 直接跳过，不写空串样本", async () => {
    let calls = 0
    const cancel = startSessionEvents(
      ctxWith([
        { type: "session.step.ended", data: { sessionID: "ses_x", tokens: { input: 5 } } },
        { type: "session.step.ended", data: { sessionID: "ses_x", assistantMessageID: "", tokens: { input: 5 } } },
      ]),
      {
        onStepEnded: () => {
          calls += 1
        },
      },
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    cancel()
    expect(calls).toBe(0)
  })

  it("别的 location 的 step.ended 不回调", async () => {
    let calls = 0
    const cancel = startSessionEvents(
      ctxWith(
        [{ type: "session.step.ended", data: { sessionID: "ses_x", assistantMessageID: "m1", tokens: { input: 5 } } }],
        { ses_x: "/other" },
      ),
      {
        onStepEnded: () => {
          calls += 1
        },
      },
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    cancel()
    expect(calls).toBe(0)
  })

  it("同目录但 workspaceID 不同的会话事件不处理", async () => {
    let calls = 0
    const cancel = startSessionEvents(
      ctxWith(
        [{ type: "session.step.ended", data: { sessionID: "ses_x", assistantMessageID: "m1", tokens: { input: 5 } } }],
        { ses_x: { directory: "/work", workspaceID: "ws_other" } },
        "/work",
        "ws_mine",
      ),
      {
        onStepEnded: () => {
          calls += 1
        },
      },
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    cancel()
    expect(calls).toBe(0)
  })

  it("session.moved 后旧实例即使宿主仍报旧目录，disowned 也挡住后续事件", async () => {
    const seen: string[] = []
    // 宿主查询故意滞后：moved 后仍返回旧目录 /a；只有 disowned 能挡住 m2。
    await runUntilDeleted(
      [
        stepEnded("ses_x", "m1"),
        {
          type: "session.moved",
          location: { directory: "/a" },
          data: { sessionID: "ses_x", location: { directory: "/b" } },
        },
        stepEnded("ses_x", "m2"),
        { type: "session.deleted", data: { sessionID: "ses_x" } },
      ],
      () => "/a",
      "/a",
      (input) => {
        seen.push(input.messageID)
      },
    )
    expect(seen).toEqual(["m1"])
  })

  it("新实例在 moved 目的地等于本实例时接管，不依赖 session.get", async () => {
    const seen: string[] = []
    let getCalls = 0
    // 会话查询故意仍指向源目录：接管后必须命中 owned，不能依赖滞后的 get 结果。
    await runUntilDeleted(
      [
        {
          type: "session.moved",
          location: { directory: "/a" },
          data: { sessionID: "ses_x", location: { directory: "/b" } },
        },
        stepEnded("ses_x", "m2"),
        { type: "session.deleted", data: { sessionID: "ses_x" } },
      ],
      () => {
        getCalls += 1
        return "/a"
      },
      "/b",
      (input) => {
        seen.push(input.messageID)
      },
    )
    expect(seen).toEqual(["m2"])
    expect(getCalls).toBe(0)
  })

  it("moved 缺少 data.location 时按迁走处理，不回退信封 source", async () => {
    const seen: string[] = []
    // 信封 location 是源目录 /a；保留 fallback 会把旧实例重新认领，m2 就会被处理。
    await runUntilDeleted(
      [
        stepEnded("ses_x", "m1"),
        {
          type: "session.moved",
          location: { directory: "/a" },
          data: { sessionID: "ses_x" },
        },
        stepEnded("ses_x", "m2"),
        { type: "session.deleted", data: { sessionID: "ses_x" } },
      ],
      () => "/a",
      "/a",
      (input) => {
        seen.push(input.messageID)
      },
    )
    expect(seen).toEqual(["m1"])
  })

  it("单条事件处理抛错时订阅继续，后续事件仍然回调", async () => {
    const seen: unknown[] = []
    await run(
      [
        {
          type: "session.step.ended",
          data: { sessionID: "ses_x", assistantMessageID: "m1", tokens: { input: 5 } },
        },
        {
          type: "session.step.ended",
          data: { sessionID: "ses_x", assistantMessageID: "m2", tokens: { input: 6 } },
        },
      ],
      (value) => {
        // 第一条故意抛错，模拟 handler 内部异常。
        if ((value as { messageID: string }).messageID === "m1") throw new Error("boom")
        seen.push(value)
      },
    )
    expect(seen).toHaveLength(1)
    expect((seen[0] as { messageID: string }).messageID).toBe("m2")
  })

  it("同一会话的事件按到达顺序串行", async () => {
    const seen: string[] = []
    const cancel = startSessionEvents(
      ctxWith([
        { type: "session.step.ended", data: { sessionID: "ses_x", assistantMessageID: "m1", tokens: { input: 5 } } },
        { type: "session.step.ended", data: { sessionID: "ses_x", assistantMessageID: "m2", tokens: { input: 6 } } },
      ]),
      {
        onStepEnded: async (input) => {
          // 第一条故意更慢：没有串行队列时会先看到 m2。
          await new Promise((resolve) => setTimeout(resolve, input.messageID === "m1" ? 20 : 0))
          seen.push(input.messageID)
        },
      },
    )
    await waitFor(() => seen.length === 2)
    cancel()
    expect(seen).toEqual(["m1", "m2"])
  })

  it("不同实例只处理自己 location 的会话，不跨实例重复记账", async () => {
    const events = [
      { type: "session.step.ended", data: { sessionID: "ses_a", assistantMessageID: "m1", tokens: { input: 5 } } },
      { type: "session.step.ended", data: { sessionID: "ses_b", assistantMessageID: "m2", tokens: { input: 6 } } },
    ]
    const directories = { ses_a: "/a", ses_b: "/b" }
    const seen: string[] = []
    // 两个实例站在同一进程的不同目录上，事件总线会把同一条事件各投一份。
    const cancelA = startSessionEvents(ctxWith(events, directories, "/a"), {
      onStepEnded: (input) => {
        seen.push(`a:${input.sessionID}`)
      },
    })
    const cancelB = startSessionEvents(ctxWith(events, directories, "/b"), {
      onStepEnded: (input) => {
        seen.push(`b:${input.sessionID}`)
      },
    })
    await waitFor(() => seen.length >= 2)
    cancelA()
    cancelB()
    expect(seen.sort()).toEqual(["a:ses_a", "b:ses_b"])
  })

  it("不同会话互不阻塞：慢会话不拖住其它会话记账", async () => {
    const order: string[] = []
    let release: () => void = () => {
      // 由 Promise executor 立即替换成真正的 resolve。
    }
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const cancel = startSessionEvents(
      ctxWith([
        {
          type: "session.step.ended",
          data: { sessionID: "ses_slow", assistantMessageID: "m1", tokens: { input: 5 } },
        },
        {
          type: "session.step.ended",
          data: { sessionID: "ses_fast", assistantMessageID: "m2", tokens: { input: 6 } },
        },
      ]),
      {
        onStepEnded: async (input) => {
          if (input.sessionID === "ses_slow") await gate
          order.push(input.sessionID)
        },
      },
    )
    await waitFor(() => order.includes("ses_fast"))
    // 慢会话还被门挡着，快会话已经记完。
    expect(order).toEqual(["ses_fast"])
    release()
    await waitFor(() => order.length === 2)
    cancel()
    expect(order).toEqual(["ses_fast", "ses_slow"])
  })

  it("未缓存 owned 的删除事件也会清本实例数据并挡住迟到写入", async () => {
    // 钩子/工具写入 state 时不会经过事件路径，owned 里可能没有这个会话；
    // 删除事件仍然必须落墓碑，否则在途压缩收尾会把 state 复活。
    const storage = memoryStorage({
      [stateKey("ses_gone")]: { blocks: [], attempts: 0 },
      [cacheHistoryKey("ses_gone")]: { v: 1, samples: [] },
      [stateKey("ses_live")]: { blocks: [], attempts: 0 },
    })
    let deleted = false
    const cancel = startSessionEvents(
      {
        location: { directory: "/work" },
        storage,
        event: {
          subscribe: async function* () {
            await Promise.resolve()
            yield { type: "session.deleted", data: { sessionID: "ses_gone" } }
          },
        },
        session: { get: () => Promise.reject(new Error("session is gone")) },
      } as unknown as Plugin.Context,
      {
        onSessionDeleted: () => {
          deleted = true
        },
      },
    )
    await waitFor(() => deleted)
    cancel()

    expect(isSessionDeleted("ses_gone")).toBe(true)
    expect(await storage.get(stateKey("ses_gone"))).toBeUndefined()
    expect(await storage.get(cacheHistoryKey("ses_gone"))).toBeUndefined()
    // 同目录另一会话不受影响。
    expect(await storage.get(stateKey("ses_live"))).toBeDefined()

    await stateStore(storage).transact("ses_gone", (state) => ({
      next: { ...state, attempts: 1 },
      result: undefined,
    }))
    expect(await storage.get(stateKey("ses_gone"))).toBeUndefined()
  })
})

describe("宿主事件过滤", () => {
  // 与 events.ts 里 handleEvent 的 switch 分支逐字对齐：新增/改名分支必须同步改这里，
  // 否则这条精确列表断言先红，提醒清单漏项（新宿主下漏过滤的事件永远收不到）。
  const EXPECTED_HANDLED_EVENT_TYPES = [
    "session.step.ended",
    "session.compaction.ended",
    "session.compaction.failed",
    "session.revert.committed",
    "session.usage.updated",
    "session.idle",
    "session.execution.succeeded",
    "session.moved",
    "session.model.selected",
    "session.deleted",
  ]

  it("HANDLED_EVENT_TYPES 与 handleEvent 分发分支逐字一致且无重复", () => {
    expect([...HANDLED_EVENT_TYPES]).toEqual(EXPECTED_HANDLED_EVENT_TYPES)
    expect(new Set(HANDLED_EVENT_TYPES).size).toBe(HANDLED_EVENT_TYPES.length)
  })

  it("isHandledEventType 对清单内为 true、清单外（含近似名/大小写差异）为 false", () => {
    for (const type of EXPECTED_HANDLED_EVENT_TYPES) {
      expect(isHandledEventType(type)).toBe(true)
    }
    for (const type of ["session.created", "session.step.started", "session.execution.failed", "", "SESSION.IDLE"]) {
      expect(isHandledEventType(type)).toBe(false)
    }
  })

  it("startSessionEvents 把 HANDLED_EVENT_TYPES 作为 types 传给 ctx.event.subscribe", async () => {
    let captured: { readonly signal?: AbortSignal; readonly types?: readonly string[] } | undefined
    const ctx = {
      location: { directory: "/work" },
      storage: memoryStorage(),
      event: {
        subscribe: async function* (options?: { readonly signal?: AbortSignal; readonly types?: readonly string[] }) {
          captured = options
          await Promise.resolve()
          yield { type: "session.deleted", data: { sessionID: "ses_cap" } }
        },
      },
      session: {
        get: ({ sessionID }: { sessionID: string }) =>
          Promise.resolve({ sessionID, location: { directory: "/work" } }),
      },
    } as unknown as Plugin.Context

    const cancel = startSessionEvents(ctx, {})
    await waitFor(() => captured !== undefined)
    cancel()

    expect(captured?.signal).toBeInstanceOf(AbortSignal)
    expect(captured?.types).toBe(HANDLED_EVENT_TYPES)
    expect(captured?.types).toEqual(EXPECTED_HANDLED_EVENT_TYPES)
  })

  it("清单内每种事件派发后订阅不退出，后续 session.deleted 哨兵仍被处理", async () => {
    for (const type of EXPECTED_HANDLED_EVENT_TYPES) {
      // 哨兵排在同会话队尾串行执行；runUntilDeleted resolve 即证明前一条没有让订阅崩掉。
      await runUntilDeleted(
        [
          { type, data: { sessionID: "ses_each" } },
          { type: "session.deleted", data: { sessionID: "ses_each" } },
        ],
        {},
        "/work",
        () => {
          // 最小载荷下不应误触 step 回调。
        },
      )
      expect(isSessionDeleted("ses_each")).toBe(true)
      clearDeletedSessions()
    }
  })

  it("session.usage.updated 不拉 session.context 全量上下文", async () => {
    let contextCalls = 0
    const events: unknown[] = [
      { type: "session.usage.updated", data: { sessionID: "ses_usage" } },
      { type: "session.deleted", data: { sessionID: "ses_usage" } },
    ]
    const ctx = {
      location: { directory: "/work" },
      storage: memoryStorage(),
      event: {
        subscribe: async function* () {
          for (const event of events) {
            await Promise.resolve()
            yield event
          }
        },
      },
      session: {
        get: ({ sessionID }: { sessionID: string }) =>
          Promise.resolve({ sessionID, location: { directory: "/work" } }),
        context: () => {
          contextCalls += 1
          return Promise.resolve([])
        },
      },
    } as unknown as Plugin.Context

    // 同会话串行：deleted 哨兵处理完即证明 usage.updated 已处理完。
    await new Promise<void>((resolve) => {
      startSessionEvents(ctx, {
        onStepEnded: () => {
          // usage.updated 不应误触 step 回调。
        },
        onSessionDeleted: () => {
          resolve()
        },
      })
    })
    expect(contextCalls).toBe(0)
  })

  it("清单外事件类型仍被运行时分发守卫忽略，且后续事件照常处理", async () => {
    const seen: string[] = []
    await runUntilDeleted(
      [
        { type: "session.step.started", data: { sessionID: "ses_x" } },
        { type: "session.unknown", data: { sessionID: "ses_x" } },
        { type: "session.deleted", data: { sessionID: "ses_x" } },
      ],
      {},
      "/work",
      (input) => {
        seen.push(input.messageID)
      },
    )
    expect(seen).toEqual([])
  })
})

describe("hasBlockInLatestCompaction", () => {
  /** 输入：messages；输出：只提供 session.context 的假 ctx。预期：用于直接验证最新 checkpoint 判定。 */
  const ctxWithContext = (messages: readonly unknown[]): Plugin.Context =>
    ({ session: { context: () => Promise.resolve(messages) } }) as unknown as Plugin.Context

  it("取最后一条 completed compaction，而不是第一条", async () => {
    const ctx = ctxWithContext([
      { type: "compaction", status: "completed", summary: "[Compressed conversation section #b1]" },
      { type: "user", text: "hi" },
      { type: "compaction", status: "completed", summary: "no marker here" },
    ])
    // b1 只在更早那条里出现：按「第一条」判定会误 commit 一个已经不存在的 pending。
    expect(await hasBlockInLatestCompaction(ctx, "ses_test", "b1")).toBe(false)
    expect(await hasBlockInLatestCompaction(ctx, "ses_test", "b9")).toBe(false)
  })

  it("最新一条包含待确认块时返回 true", async () => {
    const ctx = ctxWithContext([
      { type: "compaction", status: "completed", summary: "old" },
      { type: "user", text: "hi" },
      { type: "compaction", status: "completed", summary: "[Compressed conversation section #b7] T1" },
    ])
    expect(await hasBlockInLatestCompaction(ctx, "ses_test", "b7")).toBe(true)
  })
})

describe("压缩与回退后的统计刷新", () => {
  it("session.compaction.ended 与 session.revert.committed 会立即重算并写回 metadata", async () => {
    let metadata: Record<string, unknown> = {
      "compressed-context": {
        system: 500,
        tools: 200,
        tool: 3000,
        text: 6000,
        recent: 0,
        summaries: 0,
        media: 0,
        estimatedTotal: 9700,
        at: 1,
      },
    }
    let currentMessages: readonly unknown[] = [
      { type: "compaction", status: "completed", summary: "compact summary" },
    ]
    let updatedCount = 0
    const storage = memoryStorage()
    const cancel = startSessionEvents({
      location: { directory: "/work" },
      storage,
      event: {
        subscribe: async function* () {
          await Promise.resolve()
          yield { type: "session.compaction.ended", data: { sessionID: "ses_r", reason: "manual" } }
          await new Promise((resolve) => setTimeout(resolve, 30))
          currentMessages = [{ type: "user", text: "only one message left" }]
          yield { type: "session.revert.committed", data: { sessionID: "ses_r", to: "m1" } }
        },
      },
      session: {
        get: () => Promise.resolve({ sessionID: "ses_r", location: { directory: "/work" }, metadata }),
        update: ({ metadata: next }: { metadata: Record<string, unknown> }) => {
          metadata = next
          updatedCount += 1
          return Promise.resolve()
        },
        context: () => Promise.resolve(currentMessages),
      },
    } as unknown as Plugin.Context)

    await waitFor(() => updatedCount >= 2)
    cancel()
    const stats = metadata["compressed-context"] as { summaries: number; text: number; system: number; tools: number }
    expect(stats.system).toBe(500)
    expect(stats.tools).toBe(200)
    expect(stats.summaries).toBe(0)
    expect(stats.text).toBeGreaterThan(0)
  })

  it("压缩结束重算统计时乘当前模型自适应倍率，且不重复缩放 system/tools", async () => {
    const summary = "dense summary ".repeat(400)
    const previous = {
      system: 500,
      tools: 200,
      tool: 0,
      text: 0,
      recent: 0,
      summaries: 0,
      media: 0,
      estimatedTotal: 700,
      at: 1,
    }
    let metadata: Record<string, unknown> = { "compressed-context": previous }
    let updatedCount = 0
    const storage = memoryStorage({
      [modelScaleKey({ providerID: "provider", id: "model" })]: {
        version: 1,
        factor: 2.5,
        samples: 1,
        updatedAt: 1,
      },
    })
    const cancel = startSessionEvents({
      location: { directory: "/work" },
      storage,
      event: {
        subscribe: async function* () {
          await Promise.resolve()
          yield { type: "session.compaction.ended", data: { sessionID: "ses_scaled", reason: "manual" } }
        },
      },
      session: {
        get: () =>
          Promise.resolve({
            sessionID: "ses_scaled",
            location: { directory: "/work" },
            metadata,
            model: { providerID: "provider", id: "model" },
          }),
        update: ({ metadata: next }: { metadata: Record<string, unknown> }) => {
          metadata = next
          updatedCount += 1
          return Promise.resolve()
        },
        context: () => Promise.resolve([{ type: "compaction", status: "completed", summary }]),
      },
    } as unknown as Plugin.Context)

    await waitFor(() => updatedCount >= 1)
    cancel()
    const stats = metadata["compressed-context"] as {
      readonly system: number
      readonly tools: number
      readonly summaries: number
      readonly estimatedTotal: number
    }
    const raw = estimateCategories({
      system: [],
      tools: {},
      messages: [{ role: "user", content: [{ type: "compaction", text: summary }] }],
    })
    const expectedSummaries = Math.ceil(raw.summaries * 2.5)
    expect(stats.system).toBe(500)
    expect(stats.tools).toBe(200)
    expect(stats.summaries).toBe(expectedSummaries)
    expect(stats.estimatedTotal).toBe(700 + expectedSummaries)
  })
})
describe("会话快照失效", () => {
  it("session.model.selected 丢掉快照，下一次归属判断重新查询宿主", async () => {
    const storage = memoryStorage()
    let gets = 0
    const ctx = {
      location: { directory: "/work" },
      storage,
      event: {
        subscribe: async function* () {
          await Promise.resolve()
          yield { type: "session.model.selected", data: { sessionID: "ses_model" } }
        },
      },
      session: {
        get: ({ sessionID }: { sessionID: string }) => {
          gets += 1
          return Promise.resolve({ sessionID, location: { directory: "/work" } })
        },
      },
    } as unknown as Plugin.Context

    expect(await ownedSession(ctx, "ses_model")).toBe(true)
    const primed = gets

    startSessionEvents(ctx, {})
    await waitFor(() => peekSessionSnapshot(ctx, "ses_model") === undefined)

    expect(await ownedSession(ctx, "ses_model")).toBe(true)
    expect(gets).toBeGreaterThan(primed)
  })

  it("session.deleted 丢弃缓存历史与状态内存值", async () => {
    const storage = memoryStorage()
    const ctx = {
      location: { directory: "/work" },
      storage,
      event: {
        subscribe: async function* () {
          await Promise.resolve()
          yield { type: "session.deleted", data: { sessionID: "ses_gone" } }
        },
      },
      session: {
        get: ({ sessionID }: { sessionID: string }) =>
          Promise.resolve({ sessionID, location: { directory: "/work" } }),
        context: () =>
          Promise.resolve([
            {
              id: "m1",
              type: "assistant",
              time: { created: 1 },
              tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 90, write: 0 } },
            },
          ]),
      },
    } as unknown as Plugin.Context

    await saveState(storage, "ses_gone", { blocks: [], attempts: 3 })
    await recordCacheHistory(ctx, "ses_gone")

    startSessionEvents(ctx, {})
    // 墓碑先于 storage 删除置位（先挡迟到写入），故还要等 state key 真删完再读盘。
    await waitFor(() => isSessionDeleted("ses_gone"))
    await waitFor(async () => (await storage.get(stateKey("ses_gone"))) === undefined)

    // 内存状态已被丢弃：重新读盘看到的是空状态（key 已删除）。
    expect((await loadState(storage, "ses_gone")).attempts).toBe(0)
    // 缓存历史缓冲也被丢弃：flush 不会再写出该会话的样本。
    await flushCacheHistorySamples(storage, "ses_gone")
    expect(await storage.get("cache:samples:ses_gone")).toBeUndefined()
  })

  it("session.moved 丢弃状态快照，下一次读盘看到新 location 写入的值", async () => {
    const storage = memoryStorage()
    const ctx = {
      location: { directory: "/work" },
      storage,
      event: {
        subscribe: async function* () {
          await Promise.resolve()
          yield {
            type: "session.moved",
            data: { sessionID: "ses_moved", location: { directory: "/elsewhere" } },
          }
        },
      },
      session: {
        get: ({ sessionID }: { sessionID: string }) =>
          Promise.resolve({ sessionID, location: { directory: "/work" } }),
      },
    } as unknown as Plugin.Context

    // 先写入 3 并触发一次读，把 3 放进进程内状态缓存。
    await saveState(storage, "ses_moved", { blocks: [], attempts: 3 })
    expect((await loadState(storage, "ses_moved")).attempts).toBe(3)
    // 绕过 saveState 直接改盘，模拟另一个 location 写入新状态；缓存仍是 3。
    await storage.set(stateKey("ses_moved"), { blocks: [], attempts: 7 })
    expect((await loadState(storage, "ses_moved")).attempts).toBe(3)

    const cancel = startSessionEvents(ctx, {})
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await loadState(storage, "ses_moved")).attempts === 7) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    cancel()

    // moved 已丢弃缓存，读到的是新 location 落盘的值而不是旧的 5s 快照。
    expect((await loadState(storage, "ses_moved")).attempts).toBe(7)
  })
})
