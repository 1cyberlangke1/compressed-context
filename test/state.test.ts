import { describe, expect, it, vi } from "vitest"

import type { SummaryFields } from "../src/compression/schema.ts"
import {
  PENDING_TIMEOUT_MS,
  clearPhase,
  forgetStateCache,
  loadState,
  saveState,
  sourceIdsOf,
  stateKey,
  commitPending,
  dropPending,
  expireStalePending,
  parseState,
  retryPending,
  withPending,
  type Block,
  type State,
  type StorageLike,
} from "../src/compression/state.ts"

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

/** 输入：id + order；输出：T1 块。 */
function block(id: string, order: number): Block {
  return {
    id,
    tier: 1,
    height: 1,
    summary: summary(id),
    fromId: `m-${id}`,
    toId: `m-${id}`,
    sourceTokens: 100,
    summaryTokens: 10,
    at: order,
    order,
  }
}

/** 输入：id + tier + order + 旧字段；输出：旧版存储形状的块。 */
function legacyBlock(
  id: string,
  tier: number,
  order: number,
  tokensBefore: number,
  tokensAfter: number,
  sourceBlockIds?: readonly string[],
): Record<string, unknown> {
  return {
    id,
    tier,
    summary: summary(id),
    fromId: `m-${id}`,
    toId: `m-${id}`,
    tokensBefore,
    tokensAfter,
    at: order,
    order,
    ...(sourceBlockIds === undefined ? {} : { sourceBlockIds }),
  }
}

describe("state transitions", () => {
  it("commitPending 转正 pending，清 lastError，保留 phase", () => {
    const pending = block("b2", 2)
    const next = commitPending({
      blocks: [block("b1", 1)],
      pending,
      phase: 2,
      attempts: 2,
      lastError: "old error",
    })
    expect(next.blocks.map((item) => item.id)).toEqual(["b1", "b2"])
    expect(next.pending).toBeUndefined()
    expect(next.attempts).toBe(0)
    expect(next.phase).toBe(2)
    expect(next.lastError).toBeUndefined()
  })

  it("commitPending 保留提醒基线与计数", () => {
    const next = commitPending({
      blocks: [block("b1", 1)],
      pending: block("b2", 2),
      attempts: 0,
      nudgeBaselineTokens: 90_000,
      nudgeCount: 2,
    })
    expect(next.nudgeBaselineTokens).toBe(90_000)
    expect(next.nudgeCount).toBe(2)
  })

  it("commitPending 没有 pending 时原样返回", () => {
    const state = { blocks: [block("b1", 1)], attempts: 2, lastError: "x" }
    expect(commitPending(state)).toBe(state)
  })

  it("dropPending 清 pending/phase，attempts+1", () => {
    const next = dropPending(
      {
        blocks: [block("b1", 1)],
        pending: block("b2", 2),
        phase: 3,
        attempts: 1,
      },
      "failed",
    )
    expect(next.blocks.map((item) => item.id)).toEqual(["b1"])
    expect(next.pending).toBeUndefined()
    expect(next.phase).toBeUndefined()
    expect(next.attempts).toBe(2)
    expect(next.lastError).toBe("failed")
  })

  it("retryPending 永远保留 phase，失败不关闭合并链", () => {
    const first = retryPending({ blocks: [block("b1", 1)], phase: 2, attempts: 0 }, "bad")
    expect(first.pending).toBeUndefined()
    expect(first.phase).toBe(2)
    expect(first.attempts).toBe(1)
    const second = retryPending({ ...first, phase: 2 }, "bad")
    expect(second.phase).toBe(2)
    expect(second.attempts).toBe(2)
    const third = retryPending({ ...second, phase: 2 }, "bad")
    expect(third.phase).toBeUndefined()
    expect(third.attempts).toBe(3)
  })

  it("withPending 保留其他字段", () => {
    const next = withPending(
      { blocks: [block("b1", 1)], attempts: 2, phase: 2, lastError: "x" },
      block("b2", 2),
    )
    expect(next.blocks.map((item) => item.id)).toEqual(["b1"])
    expect(next.pending?.id).toBe("b2")
    expect(next.attempts).toBe(2)
    expect(next.phase).toBe(2)
    expect(next.lastError).toBe("x")
  })

  it("parseState 忽略旧 autoInFlight 字段", () => {
    expect(parseState({ blocks: [], attempts: 0, autoInFlight: true })).toEqual({
      blocks: [],
      attempts: 0,
    })
  })

  it("旧版 tokensBefore/tokensAfter 迁移为 sourceTokens/summaryTokens", () => {
    const parsed = parseState({ blocks: [legacyBlock("b1", 1, 1, 100, 10)], attempts: 0 })
    expect(parsed.blocks[0]).toMatchObject({ sourceTokens: 100, summaryTokens: 10 })
  })

  it("紧凑 sourceRange 读回来展开成同样的子块列表", () => {
    const parsed = parseState({
      blocks: [
        {
          id: "b3",
          tier: 2,
          height: 2,
          summary: { format: "markdown", title: "t", text: "# t\nbody" },
          fromId: "m1",
          toId: "m2",
          sourceTokens: 100,
          summaryTokens: 10,
          at: 3,
          order: 1,
          sourceRange: { first: "b1", last: "b2" },
        },
      ],
      attempts: 0,
    })
    const first = parsed.blocks[0]
    expect(first?.sourceRange).toEqual({ first: "b1", last: "b2" })
    expect(first === undefined ? [] : sourceIdsOf(first)).toEqual(["b1", "b2"])
  })

  it("旧版合并块按 sourceBlockIds 递归求原始 token 总量", () => {
    const parsed = parseState({
      blocks: [
        legacyBlock("b1", 1, 1, 100, 10),
        legacyBlock("b2", 1, 2, 300, 20),
        legacyBlock("b3", 2, 1, 30, 5, ["b1", "b2"]),
      ],
      attempts: 0,
    })
    expect(parsed.blocks.find((item) => item.id === "b3")?.sourceTokens).toBe(400)
    expect(parsed.blocks.find((item) => item.id === "b3")?.summaryTokens).toBe(5)
  })

  it("旧版合并块缺子块时保留原值，不丢状态", () => {
    const parsed = parseState({
      blocks: [legacyBlock("b3", 2, 1, 30, 5, ["missing"])],
      attempts: 0,
    })
    expect(parsed.blocks[0]).toMatchObject({ sourceTokens: 30, summaryTokens: 5 })
  })

  it("新字段优先于旧字段", () => {
    const parsed = parseState({
      blocks: [{ ...legacyBlock("b1", 1, 1, 100, 10), sourceTokens: 777, summaryTokens: 77 }],
      attempts: 0,
    })
    expect(parsed.blocks[0]).toMatchObject({ sourceTokens: 777, summaryTokens: 77 })
  })

  it("封顶前的 T4/T5 读入后夹到 3，height 退回 tier", () => {
    const parsed = parseState({
      blocks: [legacyBlock("b1", 4, 1, 100, 10), legacyBlock("b2", 5, 2, 100, 10)],
      attempts: 0,
    })
    expect(parsed.blocks.map((item) => item.tier)).toEqual([3, 3])
    expect(parsed.blocks.map((item) => item.height)).toEqual([3, 3])
  })

  it("height 原样读回；缺字段时退回 tier", () => {
    const withHeight = { ...block("b1", 1), height: 7 }
    expect(parseState({ blocks: [withHeight], attempts: 0 }).blocks[0]?.height).toBe(7)
    // legacyBlock 不带 height：回退到它自己的层。
    expect(parseState({ blocks: [legacyBlock("b2", 2, 2, 10, 1)], attempts: 0 }).blocks[0]?.height).toBe(2)
  })

  it("旧字段 depth 读的时候一次性转成 height，不再写回 depth", () => {
    const legacy = { ...block("b1", 1), depth: 6 }
    delete (legacy as { height?: number }).height
    const parsed = parseState({ blocks: [legacy], attempts: 0 })
    expect(parsed.blocks[0]?.height).toBe(6)
    // 序列化后只留 height，depth 不复活。
    const text = JSON.stringify(parsed)
    expect(text).toContain('"height":6')
    expect(text).not.toContain('"depth"')
  })
})

describe("expireStalePending", () => {
  it("首次看到无标记的 pending 时打上 pendingAt，不转正", () => {
    const state: State = { blocks: [], attempts: 0, pending: block("b1", 1) }
    const next = expireStalePending(state, 1_000)
    expect(next.pendingAt).toBe(1_000)
    expect(next.pending?.id).toBe("b1")
  })

  it("超时后强制转正并清掉 pendingAt", () => {
    const state: State = {
      blocks: [],
      attempts: 0,
      pending: block("b1", 1),
      pendingAt: 1_000,
      phase: 2,
    }
    const next = expireStalePending(state, 1_000 + PENDING_TIMEOUT_MS + 1)
    expect(next.pending).toBeUndefined()
    expect(next.pendingAt).toBeUndefined()
    expect(next.blocks.map((item) => item.id)).toEqual(["b1"])
    // 事件对账有它自己的语义：转正保留 phase，这里也一致。
    expect(next.phase).toBe(2)
  })

  it("未超时的 pending 原样保留", () => {
    const state: State = { blocks: [], attempts: 0, pending: block("b1", 1), pendingAt: 1_000 }
    expect(expireStalePending(state, 1_000 + PENDING_TIMEOUT_MS - 1)).toBe(state)
  })

  it("没有 pending 时原样返回", () => {
    const state: State = { blocks: [block("b1", 1)], attempts: 0 }
    expect(expireStalePending(state, 999_999)).toBe(state)
  })

  it("clearPhase 保留 pending 与 pendingAt", () => {
    const state: State = { blocks: [], attempts: 0, phase: 2, pending: block("b1", 1), pendingAt: 1_000 }
    const next = clearPhase(state)
    expect(next.phase).toBeUndefined()
    expect(next.pending?.id).toBe("b1")
    // pendingAt 丢了会让 pending 的过期窗口从头开始，等于把「已经在路上」的那刀又拖 10 分钟。
    expect(next.pendingAt).toBe(1_000)
  })

  it("parseState 保留 pendingAt；丢失会让超时兜底永远重置计时（打断后 pending 死锁的根因）", () => {
    const parsed = parseState({ blocks: [], attempts: 0, pending: block("b1", 1), pendingAt: 1_000 })
    expect(parsed.pending?.id).toBe("b1")
    expect(parsed.pendingAt).toBe(1_000)
    // 非 pending 或形状不对时不带 pendingAt。
    expect(parseState({ blocks: [], attempts: 0, pendingAt: 1_000 }).pendingAt).toBeUndefined()
    expect(parseState({ blocks: [], attempts: 0, pending: block("b1", 1), pendingAt: "x" }).pendingAt).toBeUndefined()
    // 超时判定基于重载后的真实时间戳：1 秒存盘、重启后仍按 1_000 起算。
    const reloaded = parseState(JSON.parse(JSON.stringify({ blocks: [], attempts: 0, pending: block("b1", 1), pendingAt: 1_000 })))
    expect(expireStalePending(reloaded, 1_000 + PENDING_TIMEOUT_MS + 1).pending).toBeUndefined()
  })
})


describe("状态读缓存", () => {
  /** 输入：无；输出：带读取计数的内存 storage。 */
  function countingStorage() {
    const values = new Map<string, unknown>()
    let gets = 0
    const storage: StorageLike = {
      get: (key) => {
        gets += 1
        return Promise.resolve(values.get(key) as never)
      },
      set: (key, value) => {
        values.set(key, value)
        return Promise.resolve()
      },
      remove: (key) => {
        values.delete(key)
        return Promise.resolve()
      },
    }
    return { storage, gets: () => gets, values }
  }

  it("saveState 之后 loadState 命中内存，不再读盘", async () => {
    const { storage, gets } = countingStorage()
    const state: State = { blocks: [block("b1", 1)], attempts: 0 }

    await saveState(storage, "ses_cache_hit", state)
    const afterSave = gets()
    expect(afterSave).toBe(0)

    expect(await loadState(storage, "ses_cache_hit")).toEqual(state)
    expect(await loadState(storage, "ses_cache_hit")).toEqual(state)
    expect(gets()).toBe(afterSave)
  })

  it("forgetStateCache 后重新读盘", async () => {
    const { storage, gets, values } = countingStorage()
    await saveState(storage, "ses_cache_forget", { blocks: [], attempts: 0 })
    values.set(stateKey("ses_cache_forget"), { blocks: [], attempts: 7 })

    expect((await loadState(storage, "ses_cache_forget")).attempts).toBe(0)
    forgetStateCache(storage, "ses_cache_forget")
    expect((await loadState(storage, "ses_cache_forget")).attempts).toBe(7)
    expect(gets()).toBe(1)
  })

  it("缓存超过 TTL 后重新读盘", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"))
    const { storage, gets } = countingStorage()
    await saveState(storage, "ses_cache_ttl", { blocks: [], attempts: 0 })
    await loadState(storage, "ses_cache_ttl")
    expect(gets()).toBe(0)

    vi.setSystemTime(new Date("2026-01-01T00:00:06Z"))
    await loadState(storage, "ses_cache_ttl")
    expect(gets()).toBe(1)
    vi.useRealTimers()
  })
})
