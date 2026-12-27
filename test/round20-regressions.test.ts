import type { Plugin } from "@opencode/plugin"
import { afterEach, describe, expect, it, vi } from "vitest"

import { blockedByState } from "../src/compression/auto/budget.ts"
import { expireStalePendingStorage } from "../src/compression/auto/pending.ts"
import { type CompactionEvent, handleCompaction } from "../src/compression/compaction.ts"
import { loadState, saveState } from "../src/compression/state.ts"
import type { StorageLike } from "../src/compression/state/types.ts"
import { normalizeLocationDirectory, sameLocation } from "../src/shared/location.ts"
import { estimateContext } from "../src/shared/tokens-context.ts"
import { usageFromWireBody } from "../src/shared/wire-usage.ts"

function memoryStorage(): StorageLike {
  const map = new Map<string, Parameters<StorageLike["set"]>[1]>()
  return {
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
}

describe("round20 regressions: compaction abort & shared accounting", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("CC-R20-1: Stage 1 落盘 pending 后在 Stage 2 被中断，不应污染 lastError/attempts 导致卡锁 10 分钟", async () => {
    vi.useFakeTimers()
    const baseTime = 1_700_000_000_000
    vi.setSystemTime(baseTime)

    const storage = memoryStorage()
    const sessionID = "ses-r20-abort-stage2"
    const bigSummary = "A".repeat(100_000)
    await saveState(storage, sessionID, {
      blocks: [
        {
          id: "b1",
          order: 1,
          tier: 2,
          height: 2,
          summary: { format: "markdown", title: "big", text: bigSummary },
          fromId: "m0",
          toId: "m1",
          sourceTokens: 50_000,
          summaryTokens: 25_000,
          at: baseTime - 60_000,
        },
        {
          id: "b2",
          order: 2,
          tier: 2,
          height: 2,
          summary: { format: "markdown", title: "big", text: bigSummary },
          fromId: "m2",
          toId: "m3",
          sourceTokens: 50_000,
          summaryTokens: 25_000,
          at: baseTime - 30_000,
        },
      ],
      attempts: 0,
      distillRounds: 0,
    })

    const controller = new AbortController()
    const abortAfterStage1Storage: StorageLike = {
      ...storage,
      set: async (key, value) => {
        await storage.set(key, value)
        if (
          typeof value === "object" &&
          value !== null &&
          "pending" in value &&
          (value as { pending?: unknown }).pending !== undefined
        ) {
          // Stage 1 刚把 pending 落盘后宿主收到用户中止信号，触发 Stage 2 入口中止。
          controller.abort()
        }
      },
    }
    const ctx = {
      directory: "/tmp",
      worktree: "/tmp",
      storage: abortAfterStage1Storage,
      session: {
        messages: () => Promise.resolve([]),
        generate: () =>
          Promise.resolve({
            text: `# Stage 1\n\n## Goal\n- finish stage 1\n\n## Progress\n- ${"completed stage 1 work ".repeat(12)}`,
          }),
      },
    } as unknown as Plugin.Context

    const event = {
      sessionID,
      model: { providerID: "openai", id: "gpt-4o", limit: { context: 128_000 } },
      signal: controller.signal,
      messages: [
        { id: "m4", role: "user", content: [{ type: "text", text: `turn 1 ${"x".repeat(400)}` }] },
        { id: "m5", role: "assistant", content: [{ type: "text", text: `reply 1 ${"y".repeat(400)}` }] },
        { id: "m6", role: "user", content: [{ type: "text", text: "turn 2" }] },
      ],
    } as unknown as CompactionEvent

    await handleCompaction(ctx, event)

    const afterAbort = await loadState(abortAfterStage1Storage, sessionID)
    expect(afterAbort.pending).toBeDefined()
    expect(afterAbort.lastError).toBeUndefined()
    expect(afterAbort.attempts).toBe(0)

    // 超过 ORPHAN_PENDING_GRACE_MS (15s) 且远小于 PENDING_TIMEOUT_MS (10m)，应能自动收口解卡。
    vi.setSystemTime(baseTime + 20_000)
    const afterGrace = await expireStalePendingStorage(ctx, sessionID)
    expect(afterGrace.pending).toBeUndefined()
    expect(blockedByState(afterGrace, baseTime + 20_000)).toBe(false)
  })

  it("CC-R20-2: Stage 1 多次用户主动中断不应递增 attempts、清空 phase 或触发失败冷却", async () => {
    vi.useFakeTimers()
    const baseTime = 1_700_000_000_000
    vi.setSystemTime(baseTime)

    const storage = memoryStorage()
    const sessionID = "ses-r20-abort-stage1"
    await saveState(storage, sessionID, {
      blocks: [
        {
          id: "b1",
          order: 1,
          tier: 1,
          height: 1,
          summary: { format: "markdown", title: "existing", text: "existing summary" },
          fromId: "m0",
          toId: "m1",
          sourceTokens: 1_000,
          summaryTokens: 50,
          at: baseTime - 60_000,
        },
      ],
      phase: 2,
      attempts: 0,
      distillRounds: 0,
    })

    const ctx = {
      directory: "/tmp",
      worktree: "/tmp",
      storage,
      session: {
        messages: () => Promise.resolve([]),
        generate: () => Promise.resolve({ text: "should not complete" }),
      },
    } as unknown as Plugin.Context

    const messages = [
      { id: "m2", role: "user", content: [{ type: "text", text: `turn 1 ${"x".repeat(400)}` }] },
      { id: "m3", role: "assistant", content: [{ type: "text", text: `reply 1 ${"y".repeat(400)}` }] },
      { id: "m4", role: "user", content: [{ type: "text", text: "turn 2" }] },
    ]

    for (let i = 0; i < 3; i += 1) {
      const controller = new AbortController()
      controller.abort()
      const event = {
        sessionID,
        model: { providerID: "openai", id: "gpt-4o", limit: { context: 128_000 } },
        signal: controller.signal,
        messages,
      } as unknown as CompactionEvent
      await expect(handleCompaction(ctx, event)).rejects.toThrow(/aborted/i)
    }

    const finalState = await loadState(storage, sessionID)
    expect(finalState.attempts).toBe(0)
    expect(finalState.phase).toBe(2)
    expect(finalState.lastError).toBeUndefined()
    expect(blockedByState(finalState, baseTime)).toBe(false)
  })

  it("CC-R20-3: wire-usage 正确处理 DeepSeek prompt_cache_miss_tokens、排除 max_output_tokens 且不重复累加同义 output 字段", () => {
    const deepseekBody = JSON.stringify({
      usage: {
        prompt_cache_hit_tokens: 800,
        prompt_cache_miss_tokens: 200,
        completion_tokens: 50,
      },
    })
    expect(usageFromWireBody(deepseekBody)).toEqual({
      input: 200,
      output: 50,
      reasoning: 0,
      cache: { read: 800, write: 0 },
    })

    const withMaxOutput = JSON.stringify({
      usage: { input_tokens: 100, output_tokens: 50, max_output_tokens: 4096 },
    })
    expect(usageFromWireBody(withMaxOutput)?.output).toBe(50)

    const withDuplicateOutput = JSON.stringify({
      usage: { prompt_tokens: 100, completion_tokens: 50, output_tokens: 50 },
    })
    expect(usageFromWireBody(withDuplicateOutput)?.output).toBe(50)
  })

  it("CC-R20-4: normalizeLocationDirectory 保留重复斜杠根目录且 sameLocation 正确匹配", () => {
    expect(normalizeLocationDirectory("///")).toBe("/")
    expect(normalizeLocationDirectory("C:///")).toBe("c:/")
    expect(normalizeLocationDirectory("C:\\\\\\")).toBe("c:/")
    expect(sameLocation({ directory: "C:///" }, { directory: "C:\\" })).toBe(true)
    expect(sameLocation({ directory: "///" }, { directory: "/" })).toBe(true)
  })

  it("CC-R20-5: tokens-collect 原地修改工具定义或工具调用参数对象时不会命中陈旧 WeakMap 缓存", () => {
    const toolDef: { description: string; input: Record<string, unknown> } = {
      description: "read",
      input: { type: "object", properties: { a: { type: "string" } } },
    }
    const defBefore = estimateContext({ system: [], tools: { read: toolDef }, messages: [] })
    toolDef.input["properties"] = { a: { type: "string", description: "x".repeat(400) } }
    const defAfter = estimateContext({ system: [], tools: { read: toolDef }, messages: [] })
    expect(defAfter.categories.tools).toBeGreaterThan(defBefore.categories.tools)
    expect(defAfter.hardCeiling).toBeGreaterThan(defBefore.hardCeiling)

    const inputObj: Record<string, unknown> = { path: "a.ts" }
    const part = { type: "tool-call", name: "write", input: inputObj }
    const messages = [{ role: "assistant", content: [part] }]
    const callBefore = estimateContext({ system: [], tools: {}, messages })
    inputObj["content"] = "hello world ".repeat(100)
    const callAfter = estimateContext({ system: [], tools: {}, messages })
    expect(callAfter.categories.tool).toBeGreaterThan(callBefore.categories.tool)
    expect(callAfter.hardCeiling).toBeGreaterThan(callBefore.hardCeiling)
  })

  it("CC-R20-6: tool-result 内的 media 项按 media.info.width/height 计费，与顶层 media 一致", () => {
    const mediaPayload = { mediaType: "image/png", info: { width: 1500, height: 1500 } }
    const topLevel = estimateContext({
      system: [],
      tools: {},
      messages: [{ role: "user", content: [{ type: "media", media: mediaPayload }] }],
    })
    const inToolResult = estimateContext({
      system: [],
      tools: {},
      messages: [
        {
          role: "user",
          content: [
            {
              type: "tool-result",
              name: "screenshot",
              result: { content: [{ type: "media", media: mediaPayload }] },
            },
          ],
        },
      ],
    })
    expect(topLevel.categories.media).toBe(3000)
    expect(inToolResult.categories.tool).toBe(3000)
  })
})
