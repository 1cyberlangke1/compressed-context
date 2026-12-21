import {mkdirSync, mkdtempSync, writeFileSync, rmSync} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { afterEach, describe, expect, it, vi } from "vitest"

import { CONFIG_FILE } from "../src/shared/config-paths.ts"

import type { CacheMessage } from "../src/shared/cache.ts"
import { saveCacheHistory } from "../src/compression/cache-history.ts"
import type { Block } from "../src/compression/state.ts"
import { saveState } from "../src/compression/state.ts"
import type { StorageLike } from "../src/compression/state.ts"
import { registerSettingsRpc } from "../src/compression/settings-rpc.ts"
import type { ServerSettings } from "../src/compression/settings.ts"
import type { SummaryFields } from "../src/compression/schema.ts"
import type { CacheDrop } from "../src/shared/cache-drops.ts"
import { createMemoryStorage as createStorage } from "./helpers.ts"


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
/** 输入：标题；输出：最小合法摘要。 */
function summary(title: string): SummaryFields {
  return {
    title,
    goal: title,
    constraints: [],
    decisions: [],
    open_items: [],
    files: [],
    facts: [],
    progress: { completed: [], active: [], blocked: [] },
  }
}

/** 输入：id + 等级 + 顺序 + 可选合并来源；输出：块。 */
function block(
  id: string,
  tier: Block["tier"],
  order: number,
  sourceBlockIds?: readonly string[],
): Block {
  return {
    id,
    tier,
    height: tier,
    summary: summary(`title-${id}`),
    fromId: "m1",
    toId: "m2",
    sourceTokens: 100,
    summaryTokens: 10,
    at: order,
    order,
    ...(sourceBlockIds === undefined ? {} : { sourceBlockIds }),
  }
}

/** 输入：id；输出：带 usage 的 assistant 消息。 */
function message(id: string): CacheMessage {
  return {
    id,
    type: "assistant",
    time: { created: 1 },
    tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 90, write: 0 } },
  }
}

/** 输入：storage + 每个会话的消息 + 可选保存回调；输出：捕获的 RPC 处理器。 */
async function createHandlers(
  storage: StorageLike,
  messagesBySession: ReadonlyMap<string, readonly CacheMessage[]>,
  onSaved?: (settings: ServerSettings) => Promise<void>,
  contextImpl?: (sessionID: string) => Promise<readonly CacheMessage[]>,
): Promise<Record<string, (input: unknown) => Promise<unknown>>> {
  const handlers: Record<string, (input: unknown) => Promise<unknown>> = {}
  const directory = trackTempDir(mkdtempSync(join(tmpdir(), "cc-settings-")))
  const opencode = join(directory, ".opencode")
  mkdirSync(opencode, { recursive: true })
  writeFileSync(join(opencode, CONFIG_FILE), "{}", "utf8")
  const ctx = {
    storage,
    location: { directory },
    session: {
      // 真实 SessionInfo 一定带 location；缺了它归属判断会把所有会话当外人。
      get: () => Promise.resolve({ location: { directory }, metadata: {} }),
      context: ({ sessionID }: { sessionID: string }) =>
        contextImpl === undefined
          ? Promise.resolve(messagesBySession.get(sessionID) ?? [])
          : contextImpl(sessionID),
    },
    rpc: {
      register: (
        _definition: unknown,
        value: Record<string, (input: unknown) => Promise<unknown>>,
      ) => {
        Object.assign(handlers, value)
        return Promise.resolve({ dispose: () => Promise.resolve() })
      },
    },
  } as unknown as Plugin.Context
  await registerSettingsRpc(ctx, onSaved === undefined ? undefined : { onSaved })
  return handlers
}

describe("blocksGet", () => {
  it("只返回 active 链，并带上渲染好的 markdown", async () => {
    const storage = createStorage()
    const b1 = block("b1", 1, 1)
    const b2 = block("b2", 1, 2)
    const merged = block("b3", 2, 1, ["b1", "b2"])
    await saveState(storage, "ses_a", { blocks: [b1, b2, merged], attempts: 0 })
    const handlers = await createHandlers(storage, new Map())
    const result = (await handlers["blocksGet"]?.({ sessionID: "ses_a" })) as {
      blocks: readonly { id: string; tier: number; format: string; sourceBlockIds?: readonly string[]; body: string }[]
    }
    expect(result.blocks).toHaveLength(1)
    expect(result.blocks[0]?.id).toBe("b3")
    expect(result.blocks[0]?.tier).toBe(2)
    expect(result.blocks[0]?.format).toBe("json")
    expect(result.blocks[0]?.sourceBlockIds).toEqual(["b1", "b2"])
    expect(result.blocks[0]?.body).toContain("## Goal")
    expect(result.blocks[0]?.body).toContain("title-b3")
  })

  it("会话没有块时返回空数组", async () => {
    const storage = createStorage()
    const handlers = await createHandlers(storage, new Map())
    const result = (await handlers["blocksGet"]?.({ sessionID: "ses_missing" })) as {
      blocks: readonly unknown[]
    }
    expect(result.blocks).toEqual([])
  })
})

describe("cacheHistoryGet", () => {
  it("先返回轻量结果，再在后台补写上下文；不阻塞 TUI 打开", async () => {
    const storage = createStorage()
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const handlers = await createHandlers(
      storage,
      new Map([
        ["ses_a", [message("m1")]],
        ["ses_b", [message("m2")]],
      ]),
      undefined,
      async (sessionID) => {
        await gate
        return [
          message(sessionID === "ses_a" ? "m1" : "m2"),
        ]
      },
    )
    const result = (await handlers["cacheHistoryGet"]?.({ sessionID: "ses_a" })) as {
      samples: readonly { messageID: string; hitRate: number }[]
    }
    // 首包不等待 context：返回空数组后由后台补写。
    expect(result.samples).toHaveLength(0)
    release?.()
    await vi.waitFor(async () => {
      const after = (await handlers["cacheHistoryGet"]?.({ sessionID: "ses_a" })) as {
        samples: readonly { messageID: string; hitRate: number }[]
      }
      expect(after.samples).toHaveLength(1)
      expect(after.samples[0]?.messageID).toBe("m1")
      expect(after.samples[0]?.hitRate).toBe(90)
    })

    const other = (await handlers["cacheHistoryGet"]?.({ sessionID: "ses_b" })) as {
      samples: readonly { messageID: string }[]
    }
    expect(other.samples.length).toBeLessThanOrEqual(1)
    await vi.waitFor(async () => {
      const after = (await handlers["cacheHistoryGet"]?.({ sessionID: "ses_b" })) as {
        samples: readonly { messageID: string }[]
      }
      expect(after.samples).toHaveLength(1)
      expect(after.samples[0]?.messageID).toBe("m2")
    })
  })

  it("侧栏只返回突变元数据，完整报文按 messageID 单独读取", async () => {
    const storage = createStorage()
    const drop: CacheDrop = {
      messageID: "m1",
      at: 1,
      prevMessageID: "m0",
      prompt: 100,
      hit: 10,
      hitRate: 10,
      prevPrompt: 100,
      prevHit: 90,
      prevHitRate: 90,
      dropPp: 80,
      cause: "system",
      bodies: { body: "current-body", previousBody: "previous-body" },
    }
    await saveCacheHistory(storage, "ses_a", { v: 2, samples: [], drops: [drop] })
    const handlers = await createHandlers(storage, new Map([["ses_a", []]]))

    const light = (await handlers["cacheHistoryGet"]?.({ sessionID: "ses_a" })) as {
      drops: readonly CacheDrop[]
    }
    expect(light.drops).toHaveLength(1)
    expect(light.drops[0]?.bodies).toBeUndefined()

    const bodies = (await handlers["cacheDropBodiesGet"]?.({
      sessionID: "ses_a",
      messageID: "m1",
    })) as { body?: string; previousBody?: string }
    expect(bodies).toEqual({ body: "current-body", previousBody: "previous-body" })
  })
})

describe("settingsSet", () => {
  it("忽略仅追加开关经 settingsSet 写盘后能由 settingsGet 读回", async () => {
    const storage = createStorage()
    const handlers = await createHandlers(storage, new Map())

    const saved = (await handlers["settingsSet"]?.({ cacheDropsIgnoreAppend: true })) as {
      ok: boolean
    }
    expect(saved.ok).toBe(true)

    const read = (await handlers["settingsGet"]?.({})) as {
      cacheDropsIgnoreAppend?: boolean
    }
    expect(read.cacheDropsIgnoreAppend).toBe(true)
  })

  it("保存成功后回调新设置，供工具切换描述", async () => {
    const storage = createStorage()
    const saved: ServerSettings[] = []
    const handlers = await createHandlers(storage, new Map(), (settings) => {
      saved.push(settings)
      return Promise.resolve()
    })
    const result = (await handlers["settingsSet"]?.({ summaryFormat: "babel" })) as { ok: boolean }
    expect(result.ok).toBe(true)
    expect(saved).toHaveLength(1)
    expect(saved[0]?.summaryFormat).toBe("babel")
  })

  it("非法值不落盘也不回调", async () => {
    const storage = createStorage()
    const saved: ServerSettings[] = []
    const handlers = await createHandlers(storage, new Map(), (settings) => {
      saved.push(settings)
      return Promise.resolve()
    })
    const result = (await handlers["settingsSet"]?.({ summaryFormat: "yaml" })) as { ok: boolean }
    expect(result.ok).toBe(false)
    expect(saved).toEqual([])
  })
})

describe("statsGet", () => {
  it("metadata 已有统计时直接返回，不重读整段上下文", async () => {
    const storage = createStorage()
    const directory = trackTempDir(mkdtempSync(join(tmpdir(), "cc-stats-")))
    const opencode = join(directory, ".opencode")
    mkdirSync(opencode, { recursive: true })
    writeFileSync(join(opencode, CONFIG_FILE), "{}", "utf8")
    let contextCalls = 0
    const existing = {
      system: 1200,
      tools: 400,
      tool: 5000,
      text: 8000,
      recent: 0,
      summaries: 0,
      media: 0,
      estimatedTotal: 14600,
      at: 1,
    }
    const metadata: Record<string, unknown> = {
      "compressed-context": existing,
    }
    const handlers: Record<string, (input: unknown) => Promise<unknown>> = {}
    const ctx = {
      storage,
      location: { directory },
      session: {
        get: () => Promise.resolve({ location: { directory }, metadata }),
        context: () => {
          contextCalls += 1
          return Promise.resolve([])
        },
      },
      rpc: {
        register: (
          _definition: unknown,
          value: Record<string, (input: unknown) => Promise<unknown>>,
        ) => {
          Object.assign(handlers, value)
          return Promise.resolve({ dispose: () => Promise.resolve() })
        },
      },
    } as unknown as Plugin.Context
    await registerSettingsRpc(ctx)
    const result = (await handlers["statsGet"]?.({ sessionID: "ses_a" })) as {
      stats?: typeof existing
    }
    expect(result.stats).toEqual(existing)
    expect(contextCalls).toBe(0)
  })

  it("metadata 缺失时从最新 completed compaction 之后的上下文重算", async () => {
    const storage = createStorage()
    const directory = trackTempDir(mkdtempSync(join(tmpdir(), "cc-stats-")))
    const opencode = join(directory, ".opencode")
    mkdirSync(opencode, { recursive: true })
    writeFileSync(join(opencode, CONFIG_FILE), "{}", "utf8")
    let metadata: Record<string, unknown> = {}
    const handlers: Record<string, (input: unknown) => Promise<unknown>> = {}
    const ctx = {
      storage,
      location: { directory },
      session: {
        get: () => Promise.resolve({ location: { directory }, metadata }),
        update: ({ metadata: next }: { metadata: Record<string, unknown> }) => {
          metadata = next
          return Promise.resolve()
        },
        context: () =>
          Promise.resolve([
            { type: "user", text: "old huge message ".repeat(200) },
            {
              type: "compaction",
              status: "completed",
              summary: "<conversation-checkpoint><summary>## Goal\ncompressed goal</summary><recent-context>recent line</recent-context></conversation-checkpoint>",
            },
            { type: "user", text: "hello after compaction" },
          ]),
      },
      rpc: {
        register: (
          _definition: unknown,
          value: Record<string, (input: unknown) => Promise<unknown>>,
        ) => {
          Object.assign(handlers, value)
          return Promise.resolve({ dispose: () => Promise.resolve() })
        },
      },
    } as unknown as Plugin.Context
    await registerSettingsRpc(ctx)
    const result = (await handlers["statsGet"]?.({ sessionID: "ses_a" })) as {
      stats?: { system: number; tools: number; summaries: number; recent: number; text: number; estimatedTotal: number }
    }
    expect(result.stats).toBeDefined()
    expect(result.stats?.system).toBe(0)
    expect(result.stats?.tools).toBe(0)
    expect(result.stats?.summaries).toBeGreaterThan(0)
    expect(result.stats?.recent).toBeGreaterThan(0)
    expect(result.stats?.text).toBeGreaterThan(0)
    expect(result.stats?.text).toBeLessThan(100)
    expect(metadata["compressed-context"]).toMatchObject({
      system: 0,
      tools: 0,
      estimatedTotal: result.stats?.estimatedTotal,
    })
  })
})


