import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { Schema } from "effect"
import { afterEach, describe, expect, it } from "vitest"

import { CONFIG_FILE } from "../src/shared/config-paths.ts"
import { clearConfigCache } from "../src/compression/settings.ts"

import { renderActiveSummary } from "../src/compression/active-summary-cache.ts"
import { blockedByState, FAILURE_BASE_COOLDOWN_MS, FAILURE_MAX_COOLDOWN_MS, failureCooldownMs } from "../src/compression/auto/budget.ts"
import { promptTokensFrom } from "../src/compression/auto/prompt-tokens.ts"
import { handleCompaction, type CompactionEvent } from "../src/compression/compaction.ts"
import { handleCompactionEvent } from "../src/compression/events.ts"
import {
  getCompactionProgress,
  onCompactionProgress,
  resetProgressRegistryForTest,
  type CompactionProgress,
} from "../src/compression/progress.ts"
import type { MessageLike } from "../src/compression/select.ts"
import {
  acquireCompactionLock,
  endCompaction,
  isCompactionInFlight,
  refreshCompactionLock,
} from "../src/compression/inflight.ts"
import { loadState, MAX_DISTILL_ROUNDS, saveState, sourceIdsOf, type Block, type StorageLike } from "../src/compression/state.ts"
import { commitPending, MAX_RETRY_ATTEMPTS } from "../src/compression/state/transitions.ts"

const tempDirs: string[] = []

function createMemoryStorage(): StorageLike & { readonly directory: string } {
  const directory = mkdtempSync(join(tmpdir(), "cc-resilience-"))
  tempDirs.push(directory)
  const map = new Map<string, Schema.Json>()
  return {
    directory,
    get: (key) => Promise.resolve(map.get(key)),
    set: (key, value) => {
      if (key === "settings") {
        const dir = join(directory, ".opencode")
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, CONFIG_FILE), JSON.stringify(value), "utf8")
        clearConfigCache()
        return Promise.resolve()
      }
      map.set(key, value)
      return Promise.resolve()
    },
    remove: (key) => {
      map.delete(key)
      return Promise.resolve()
    },
  }
}

function makeSummary(tag: string, pad = 220) {
  return {
    title: `摘要 ${tag}`,
    goal: `完成 ${tag} 目标 ${"g".repeat(Math.max(10, pad))}`,
    constraints: ["保持低内存"],
    decisions: [`决定 ${tag}`],
    progress: { completed: [tag], active: [], blocked: [] },
    open_items: [],
    files: ["src/index.ts"],
    facts: [`事实 ${tag}`],
  }
}

function longBlock(id: string, tier: number, order: number, chars = 4500): Block {
  return {
    id,
    tier,
    height: tier,
    summary: makeSummary(id, chars),
    fromId: `${id}-from`,
    toId: `${id}-to`,
    sourceTokens: Math.ceil(chars / 2),
    summaryTokens: Math.ceil(chars / 4),
    at: order * 1000,
    order,
  }
}

function makeMessages(tag: string, chars = 16_000): MessageLike[] {
  return [
    {
      id: `${tag}-m1`,
      role: "user",
      content: [{ type: "text", text: `请分析 ${tag}: ${"a".repeat(chars)}` }],
    },
    {
      id: `${tag}-m2`,
      role: "assistant",
      content: [{ type: "text", text: `已完成 ${tag} 的初步分析。` }],
    },
  ]
}

function makeFakeCtx(
  storage: StorageLike & { readonly directory?: string },
  onGenerate: (input: { readonly sessionID: string; readonly prompt: string }) => Promise<{ readonly text: string }>,
): Plugin.Context {
  return {
    storage,
    location: { directory: storage.directory ?? "/tmp/test-resilience" },
    session: {
      generate: onGenerate,
      get: () => Promise.resolve({ model: { providerID: "fake", id: "model" } }),
      context: () => Promise.resolve([]),
    },
    model: {
      list: () => Promise.resolve({ data: [] }),
    },
  } as unknown as Plugin.Context
}

afterEach(() => {
  resetProgressRegistryForTest()
  clearConfigCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe("单次大压缩、断点回收与随机鹦鹉韧性测试", () => {
  it("单次大压缩：一次 compaction 内自动完成 原文→T1 + T1×3→T2 直至预算内，不留多余 phase", async () => {
    const storage = createMemoryStorage()
    await storage.set("settings", {
      models: { model: { contextLimit: 50_000 } },
      summaryBlockPercent: 20,
      summaryTotalPercent: 2, // 预算约 800 tokens
      recentT1Blocks: 0,
      summaryFormat: "json",
    })
    await saveState(storage, "ses_single_pass", {
      blocks: [longBlock("b1", 1, 1, 3000), longBlock("b2", 1, 2, 3000)],
      attempts: 0,
    })

    const calls: string[] = []
    const seenProgress: CompactionProgress[] = []
    const off = onCompactionProgress((p) => {
      if (p.sessionID === "ses_single_pass") seenProgress.push(p)
    })

    const ctx = makeFakeCtx(storage, ({ prompt }) => {
      calls.push(prompt)
      if (calls.length === 1) {
        // 阶段 1：折新原文 -> T1
        return Promise.resolve({ text: JSON.stringify(makeSummary("t1-new", 220)) })
      }
      // 阶段 2：把 3 个 T1 合并为紧凑的 T2，落回预算内
      return Promise.resolve({ text: JSON.stringify({ candidate: 3, ...makeSummary("t2-merged", 180) }) })
    })

    const event: CompactionEvent = {
      sessionID: "ses_single_pass",
      model: { providerID: "fake", id: "model" },
      messages: makeMessages("single-pass", 18_000),
    }

    await handleCompaction(ctx, event)
    off()

    const state = await loadState(storage, "ses_single_pass")
    expect(calls).toHaveLength(2)
    expect(state.lastError).toBeUndefined()
    expect(state.phase).toBeUndefined()
    expect(state.pending?.tier).toBe(2)
    expect(event.result?.summary).toBeDefined()
    expect(event.result?.metadata?.["stagesCompleted"]).toBe(2)
    // 进度条经历了 fold(0->1)、merge(1->2)、最终关闭(active=false)
    expect(seenProgress.some((p) => p.active && p.kind === "fold" && p.fromTier === 0 && p.toTier === 1)).toBe(true)
    expect(seenProgress.some((p) => p.active && p.kind === "merge" && p.fromTier === 1 && p.toTier === 2)).toBe(true)
    expect(seenProgress[seenProgress.length - 1]?.active).toBe(false)
    expect(getCompactionProgress("ses_single_pass")).toBeUndefined()
  })

  it("断点回收（零浪费）：第 1/2 级成功、第 3 级网络断连时保留前两级成果，下次直接从第 3 级继续", async () => {
    const storage = createMemoryStorage()
    await storage.set("settings", {
      models: { model: { contextLimit: 50_000 } },
      summaryBlockPercent: 20,
      summaryTotalPercent: 1, // 预算极紧（约 400 tokens）
      recentT1Blocks: 0,
      summaryFormat: "json",
    })
    await saveState(storage, "ses_recycle", {
      blocks: [longBlock("b1", 1, 1, 3000), longBlock("b2", 1, 2, 3000), longBlock("b3", 1, 3, 3000)],
      attempts: 0,
    })

    let callNum = 0
    const ctx = makeFakeCtx(storage, () => {
      callNum += 1
      if (callNum === 1) {
        // 阶段 1：原文 -> b4 (T1) 成功
        return Promise.resolve({ text: JSON.stringify(makeSummary("stage1-t1", 260)) })
      }
      if (callNum === 2) {
        // 阶段 2：合并前 2 个 T1 -> b5 (T2) 成功，但总摘要依然略超预算，触发阶段 3
        return Promise.resolve({ text: JSON.stringify({ candidate: 2, ...makeSummary("stage2-t2", 260) }) })
      }
      if (callNum === 3) {
        // 阶段 3：模拟网络波动断连！
        return Promise.reject(new Error("ECONNRESET: socket hang up"))
      }
      // 下一轮续压：直接进入阶段 3，一次成功落入预算内！
      return Promise.resolve({ text: JSON.stringify({ candidate: 2, ...makeSummary("stage3-final", 120) }) })
    })

    const event1: CompactionEvent = {
      sessionID: "ses_recycle",
      model: { providerID: "fake", id: "model" },
      messages: makeMessages("recycle", 16_000),
    }

    // 关键：前两级已经成功，不应把整个 compaction 抛错作废！
    await handleCompaction(ctx, event1)
    expect(callNum).toBe(3)
    expect(event1.result?.summary).toBeDefined()
    expect(event1.result?.metadata?.["stagesCompleted"]).toBe(2)

    const midState = await loadState(storage, "ses_recycle")
    expect(midState.lastError).toContain("ECONNRESET")
    // b4(T1) 已转正进 blocks，b5(T2) 在 pending，前两级成果 100% 保留！
    expect(midState.blocks.some((b) => b.id === "b4")).toBe(true)
    expect(midState.pending?.id).toBe("b5")
    expect(midState.pending?.tier).toBe(2)
    expect(midState.phase).toBe(2)

    // 模拟宿主发出 compaction.ended，pending b5 转正，下一次续压直接从剩余块继续，绝不重跑阶段 1/2！
    const endedCtx = {
      ...ctx,
      session: {
        ...ctx.session,
        context: () => Promise.resolve([{ type: "compaction", status: "completed", summary: event1.result?.summary }]),
      },
    } as unknown as Plugin.Context
    await handleCompactionEvent(endedCtx, "ended", "ses_recycle")

    const event2: CompactionEvent = {
      sessionID: "ses_recycle",
      model: { providerID: "fake", id: "model" },
      messages: [{ id: "m-tiny", role: "user", content: [{ type: "text", text: "ok" }] }],
    }
    await handleCompaction(ctx, event2)
    expect(callNum).toBe(4) // 仅增加 1 次调用，零浪费前两级！
  })

  it("绝不无限重试：连续网络失败达到 MAX_RETRY_ATTEMPTS 后自动清掉 phase 刹车", async () => {
    const storage = createMemoryStorage()
    await storage.set("settings", {
      models: { model: { contextLimit: 50_000 } },
      summaryBlockPercent: 20,
      summaryTotalPercent: 1,
      recentT1Blocks: 0,
      summaryFormat: "json",
    })
    await saveState(storage, "ses_no_inf_retry", {
      blocks: [longBlock("b1", 1, 1, 3000), longBlock("b2", 1, 2, 3000)],
      attempts: 0,
      phase: 2,
    })

    const ctx = makeFakeCtx(storage, () => Promise.reject(new Error("503 Service Unavailable")))

    for (let i = 1; i <= MAX_RETRY_ATTEMPTS; i += 1) {
      const event: CompactionEvent = {
        sessionID: "ses_no_inf_retry",
        model: { providerID: "fake", id: "model" },
        messages: [],
      }
      await expect(handleCompaction(ctx, event)).rejects.toThrow("503 Service Unavailable")
    }

    const finalState = await loadState(storage, "ses_no_inf_retry")
    expect(finalState.attempts).toBe(MAX_RETRY_ATTEMPTS)
    // 达到上限后 phase 自动清空，绝不无限重试！
    expect(finalState.phase).toBeUndefined()
  })

  it("模型抽风测试：摘要比原文更长、乱码、越界 candidate 均被安全拦截不损坏状态", async () => {
    const storage = createMemoryStorage()
    await storage.set("settings", {
      models: { model: { contextLimit: 50_000 } },
      summaryBlockPercent: 20,
      summaryTotalPercent: 2,
      summaryFormat: "json",
    })

    // 场景 A：模型吐出比原文更长的废话摘要（原文 6000 字符，模型吐出 9000 字符）
    const ctxLonger = makeFakeCtx(storage, () => Promise.resolve({
      text: JSON.stringify(makeSummary("bloat", 9_000)),
    }))
    const eventLonger: CompactionEvent = {
      sessionID: "ses_bloat",
      model: { providerID: "fake", id: "model" },
      messages: makeMessages("short-src", 6_000),
    }
    await expect(handleCompaction(ctxLonger, eventLonger)).rejects.toThrow(/not smaller than the source/i)
    const stateBloat = await loadState(storage, "ses_bloat")
    expect(stateBloat.blocks).toHaveLength(0)
    expect(stateBloat.pending).toBeUndefined()

    // 场景 B：模型抽风返回乱码 + 越界 candidate=999
    await saveState(storage, "ses_parrot", {
      blocks: [longBlock("b1", 1, 1, 3000), longBlock("b2", 1, 2, 3000)],
      attempts: 0,
      phase: 2,
    })
    const weirdReplies = ["", "🦜随机鹦鹉乱敲!!!", JSON.stringify({ candidate: 999, ...makeSummary("bad", 200) })]
    let idx = 0
    const ctxParrot = makeFakeCtx(storage, () => Promise.resolve({
      text: weirdReplies[idx++ % weirdReplies.length] ?? "",
    }))
    const eventParrot: CompactionEvent = {
      sessionID: "ses_parrot",
      model: { providerID: "fake", id: "model" },
      messages: [],
    }
    await expect(handleCompaction(ctxParrot, eventParrot)).rejects.toThrow()
    const stateParrot = await loadState(storage, "ses_parrot")
    // 原有 b1 / b2 完好无损，绝不损坏历史块
    expect(stateParrot.blocks.map((b) => b.id)).toEqual(["b1", "b2"])
  })

  it("实在压不下去（无进展极限刹车）：单块 T3 压缩后仍不缩小则立即收敛清 phase", async () => {
    const storage = createMemoryStorage()
    await storage.set("settings", {
      models: { model: { contextLimit: 50_000 } },
      summaryBlockPercent: 20,
      summaryTotalPercent: 1, // 预算 ~400 tokens
      recentT1Blocks: 0,
      summaryFormat: "json",
    })
    // 单个高熵大块 T3（确保 BPE token 远超 500 预算）；模型每次只勉强少几个字符，整链渲染后 token 几乎不减
    await saveState(storage, "ses_uncompressible", {
      blocks: [longBlock("b1", 3, 1, 8000)],
      attempts: 0,
      phase: 2,
    })

    let calls = 0
    const ctx = makeFakeCtx(storage, () => {
      calls += 1
      // 返回一个刚好比源少 10 字符（缩减不足 5%），触发无进展极限刹车
      return Promise.resolve({ text: JSON.stringify({ candidate: 1, ...makeSummary("t3-same", 7990) }) })
    })

    const event: CompactionEvent = {
      sessionID: "ses_uncompressible",
      model: { providerID: "fake", id: "model" },
      messages: [],
    }
    await handleCompaction(ctx, event)

    const state = await loadState(storage, "ses_uncompressible")
    // 发现无进展后立刻刹车，绝不会无限循环压下去！
    expect(calls).toBeLessThanOrEqual(2)
    expect(state.phase).toBeUndefined()
    expect(event.result?.metadata?.["uncompressible"]).toBe(true)
  })

  it("高并发多会话隔离：8 个会话并行压缩（含成功、部分失败、全失败），零串会话且进度独立清空", async () => {
    const storage = createMemoryStorage()
    await storage.set("settings", {
      models: { model: { contextLimit: 50_000 } },
      summaryBlockPercent: 20,
      summaryTotalPercent: 2,
      recentT1Blocks: 0,
      summaryFormat: "json",
    })

    const sessionIDs = Array.from({ length: 8 }, (_, i) => `ses_concurrent_${i.toString()}`)
    for (const sid of sessionIDs) {
      await saveState(storage, sid, {
        blocks: [longBlock("b1", 1, 1, 2800), longBlock("b2", 1, 2, 2800)],
        attempts: 0,
      })
    }

    const perSessionCalls = new Map<string, number>()
    const progressBySession = new Map<string, CompactionProgress[]>()
    const off = onCompactionProgress((p) => {
      const list = progressBySession.get(p.sessionID) ?? []
      list.push(p)
      progressBySession.set(p.sessionID, list)
    })

    const ctx = makeFakeCtx(storage, async ({ sessionID }) => {
      const n = (perSessionCalls.get(sessionID) ?? 0) + 1
      perSessionCalls.set(sessionID, n)
      // 模拟交错延迟，制造真实并发竞态
      await new Promise((r) => setTimeout(r, (sessionID.charCodeAt(sessionID.length - 1) % 4) * 5))
      // 偶数会话正常两级完成；奇数会话第 2 级模拟网络抖动失败（应保留第 1 级）
      const isOdd = Number(sessionID.slice(-1)) % 2 === 1
      if (n === 1) {
        return { text: JSON.stringify(makeSummary(`${sessionID}-t1`, 240)) }
      }
      if (isOdd) {
        throw new Error(`network jitter on ${sessionID}`)
      }
      return { text: JSON.stringify({ candidate: 3, ...makeSummary(`${sessionID}-t2`, 180) }) }
    })

    const events: CompactionEvent[] = sessionIDs.map((sid) => ({
      sessionID: sid,
      model: { providerID: "fake", id: "model" },
      messages: makeMessages(sid, 15_000),
    }))

    await Promise.all(events.map((ev) => handleCompaction(ctx, ev)))
    off()

    for (let i = 0; i < sessionIDs.length; i += 1) {
      const sid = sessionIDs[i]
      const ev = events[i]
      if (sid === undefined || ev === undefined) throw new Error("missing session")
      const st = await loadState(storage, sid)
      const isOdd = i % 2 === 1

      // 1. 每个会话结果里只包含自己的标记，绝不串进其他会话的内容
      expect(ev.result?.summary).toContain(sid)
      for (const other of sessionIDs) {
        if (other !== sid) {
          expect(ev.result?.summary).not.toContain(other)
        }
      }

      // 2. 偶数会话两级都成功；奇数会话保留第 1 级 T1 成果且记录了抖动错误
      if (isOdd) {
        expect(st.pending?.tier).toBe(1)
        expect(st.lastError).toContain(`network jitter on ${sid}`)
      } else {
        expect(st.pending?.tier).toBe(2)
        expect(st.lastError).toBeUndefined()
      }

      // 3. 每个会话都有独立进度流且收尾已清理
      const pList = progressBySession.get(sid) ?? []
      expect(pList.length).toBeGreaterThanOrEqual(2)
      expect(pList.every((p) => p.sessionID === sid)).toBe(true)
      expect(pList[pList.length - 1]?.active).toBe(false)
      expect(getCompactionProgress(sid)).toBeUndefined()
    }
  })
  it("持续断网熔断与指数退避：一直失败触发 30s→5m 熔断冷却，冷却期零请求，恢复后自动归零", async () => {
    const storage = createMemoryStorage()
    await storage.set("settings", {
      models: { model: { contextLimit: 50_000 } },
      summaryBlockPercent: 20,
      summaryTotalPercent: 2,
      summaryFormat: "json",
    })

    let offline = true
    const ctx = makeFakeCtx(storage, () => {
      if (offline) return Promise.reject(new Error("ENETUNREACH: network is unreachable"))
      return Promise.resolve({ text: JSON.stringify(makeSummary("recovered-t1", 200)) })
    })

    // 连续 3 次阶段 1 全断网失败：attempts 递增至 MAX_RETRY_ATTEMPTS，进入熔断冷却
    for (let i = 1; i <= MAX_RETRY_ATTEMPTS; i += 1) {
      const ev: CompactionEvent = {
        sessionID: "ses_always_offline",
        model: { providerID: "fake", id: "model" },
        messages: makeMessages("offline", 16_000),
      }
      await expect(handleCompaction(ctx, ev)).rejects.toThrow("ENETUNREACH")
      const st = await loadState(storage, "ses_always_offline")
      expect(st.attempts).toBe(i)
      expect(st.lastErrorAt).toBeDefined()
      if (i < MAX_RETRY_ATTEMPTS) {
        expect(blockedByState(st)).toBe(false)
      } else {
        // 达到上限：立刻熔断，冷却期内自动压缩完全静默不再白发请求
        expect(blockedByState(st)).toBe(true)
      }
    }

    const tripped = await loadState(storage, "ses_always_offline")
    const errAt = tripped.lastErrorAt ?? Date.now()
    expect(failureCooldownMs(MAX_RETRY_ATTEMPTS)).toBe(FAILURE_BASE_COOLDOWN_MS)
    expect(failureCooldownMs(MAX_RETRY_ATTEMPTS + 1)).toBe(FAILURE_BASE_COOLDOWN_MS * 2)
    expect(failureCooldownMs(MAX_RETRY_ATTEMPTS + 20)).toBe(FAILURE_MAX_COOLDOWN_MS)
    // 冷却中：仍拦截
    expect(blockedByState(tripped, errAt + FAILURE_BASE_COOLDOWN_MS - 1)).toBe(true)
    // 冷却结束后：放行试探
    expect(blockedByState(tripped, errAt + FAILURE_BASE_COOLDOWN_MS + 1)).toBe(false)

    // 模拟网络恢复后再次压缩：成功并彻底归零 attempts 与 lastError
    offline = false
    const recoverEv: CompactionEvent = {
      sessionID: "ses_always_offline",
      model: { providerID: "fake", id: "model" },
      messages: makeMessages("offline", 16_000),
    }
    await handleCompaction(ctx, recoverEv)
    const recovered = await loadState(storage, "ses_always_offline")
    expect(recovered.attempts).toBe(0)
    expect(recovered.lastError).toBeUndefined()
    expect(recovered.lastErrorAt).toBeUndefined()
    expect(blockedByState({ blocks: recovered.blocks, attempts: recovered.attempts })).toBe(false)
  })

  it("同会话疯狂并发重入：10 路同时敲同一 sessionID 仅执行 1 次压缩且锁正常释放", async () => {
    const storage = createMemoryStorage()
    await storage.set("settings", {
      models: { model: { contextLimit: 50_000 } },
      summaryBlockPercent: 20,
      summaryTotalPercent: 5,
      summaryFormat: "json",
    })

    let generateCalls = 0
    const ctx = makeFakeCtx(storage, async () => {
      generateCalls += 1
      await new Promise((r) => setTimeout(r, 25))
      return { text: JSON.stringify(makeSummary("single-winner", 200)) }
    })

    const events: CompactionEvent[] = Array.from({ length: 10 }, () => ({
      sessionID: "ses_hammer",
      model: { providerID: "fake", id: "model" },
      messages: makeMessages("hammer", 16_000),
    }))
    await Promise.all(events.map((ev) => handleCompaction(ctx, ev)))

    expect(generateCalls).toBe(1)
    expect(events.filter((ev) => ev.result !== undefined)).toHaveLength(1)
    expect(getCompactionProgress("ses_hammer")).toBeUndefined()
  })

  it("畸形输入与损坏持久化状态：空消息/纯空白消息/坏 JSON 状态均安全降级不崩溃", async () => {
    const storage = createMemoryStorage()
    await storage.set("settings", {
      models: { model: { contextLimit: 50_000 } },
      summaryFormat: "json",
    })
    // 故意写入损坏的 state JSON
    await storage.set("compression:state:ses_corrupt", { blocks: "not-an-array", attempts: "NaN" })

    let calls = 0
    const ctx = makeFakeCtx(storage, () => {
      calls += 1
      return Promise.resolve({ text: JSON.stringify(makeSummary("should-not-run", 100)) })
    })

    const emptyEv: CompactionEvent = {
      sessionID: "ses_corrupt",
      model: { providerID: "fake", id: "model" },
      messages: [
        { id: "m1", role: "user", content: [{ type: "text", text: "   \n\t  " }] },
      ],
    }
    await handleCompaction(ctx, emptyEv)
    expect(calls).toBe(0)
    expect(emptyEv.result).toBeUndefined()
  })

  it("网络反复闪断再恢复（flaky jitter）：502 → ETIMEDOUT → 阶段1成功/阶段2断连 → 回收阶段1后阶段2一次通过", async () => {
    const storage = createMemoryStorage()
    await storage.set("settings", {
      models: { model: { contextLimit: 50_000 } },
      summaryBlockPercent: 20,
      summaryTotalPercent: 2,
      recentT1Blocks: 0,
      summaryFormat: "json",
    })
    await saveState(storage, "ses_flaky", {
      blocks: [longBlock("b1", 1, 1, 3000), longBlock("b2", 1, 2, 3000)],
      attempts: 0,
    })

    let step = 0
    const ctx = makeFakeCtx(storage, () => {
      step += 1
      if (step === 1) return Promise.reject(new Error("502 Bad Gateway"))
      if (step === 2) return Promise.reject(new Error("ETIMEDOUT: request timed out"))
      if (step === 3) return Promise.resolve({ text: JSON.stringify(makeSummary("flaky-t1", 220)) })
      if (step === 4) return Promise.reject(new Error("ECONNRESET during T2"))
      return Promise.resolve({ text: JSON.stringify({ candidate: 3, ...makeSummary("flaky-t2", 160) }) })
    })

    // 第 1 次：502
    await expect(
      handleCompaction(ctx, {
        sessionID: "ses_flaky",
        model: { providerID: "fake", id: "model" },
        messages: makeMessages("flaky", 16_000),
      }),
    ).rejects.toThrow("502")
    expect((await loadState(storage, "ses_flaky")).attempts).toBe(1)

    // 第 2 次：ETIMEDOUT（尚未到上限 3，不熔断）
    await expect(
      handleCompaction(ctx, {
        sessionID: "ses_flaky",
        model: { providerID: "fake", id: "model" },
        messages: makeMessages("flaky", 16_000),
      }),
    ).rejects.toThrow("ETIMEDOUT")
    expect((await loadState(storage, "ses_flaky")).attempts).toBe(2)

    // 第 3 次：阶段 1(T1) 成功、阶段 2(T2) 断连 → 必须回收阶段 1 成果，不抛错作废！
    const ev3: CompactionEvent = {
      sessionID: "ses_flaky",
      model: { providerID: "fake", id: "model" },
      messages: makeMessages("flaky", 16_000),
    }
    await handleCompaction(ctx, ev3)
    expect(ev3.result?.summary).toBeDefined()
    expect(ev3.result?.metadata?.["stagesCompleted"]).toBe(1)
    const mid = await loadState(storage, "ses_flaky")
    expect(mid.pending?.tier).toBe(1)
    expect(mid.lastError).toContain("ECONNRESET")

    // 宿主转正 pending T1 后，第 4 次续压直接完成 T2 且彻底清空错误与计数
    const endedCtx = {
      ...ctx,
      session: {
        ...ctx.session,
        context: () => Promise.resolve([{ type: "compaction", status: "completed", summary: ev3.result?.summary }]),
      },
    } as unknown as Plugin.Context
    await handleCompactionEvent(endedCtx, "ended", "ses_flaky")

    const ev4: CompactionEvent = {
      sessionID: "ses_flaky",
      model: { providerID: "fake", id: "model" },
      messages: [],
    }
    await handleCompaction(ctx, ev4)
    expect(step).toBe(5)
    const done = await loadState(storage, "ses_flaky")
    expect(done.attempts).toBe(0)
    expect(done.lastError).toBeUndefined()
    expect(done.phase).toBeUndefined()
  })

  it("原文索引写入失败（模拟磁盘满 ENOSPC）：best-effort 兜底，不拖垮主压缩流程", async () => {
    const base = createMemoryStorage()
    const storage: StorageLike & { readonly directory: string } = {
      directory: base.directory,
      get: (key) => base.get(key),
      remove: (key) => base.remove(key),
      set: (key, value) => {
        if (key.startsWith("compression:transcript:")) {
          return Promise.reject(new Error("ENOSPC: no space left on device"))
        }
        return base.set(key, value)
      },
    }
    await storage.set("settings", {
      models: { model: { contextLimit: 50_000 } },
      summaryBlockPercent: 20,
      summaryTotalPercent: 10,
      summaryFormat: "json",
    })

    const ctx = makeFakeCtx(storage, () =>
      Promise.resolve({ text: JSON.stringify(makeSummary("enospc-ok", 200)) }),
    )
    const ev: CompactionEvent = {
      sessionID: "ses_enospc",
      model: { providerID: "fake", id: "model" },
      messages: makeMessages("enospc", 16_000),
    }
    await handleCompaction(ctx, ev)
    expect(ev.result?.summary).toBeDefined()
    const st = await loadState(storage, "ses_enospc")
    expect(st.pending?.tier).toBe(1)
    expect(st.lastError).toBeUndefined()
  })

  it("LLM 永久卡死超时：generateTimeoutMs 兜底退出，释放锁与进度条，不卡死 30 分钟", async () => {
    const storage = createMemoryStorage()
    await storage.set("settings", {
      models: { model: { contextLimit: 50_000 } },
      summaryBlockPercent: 20,
      summaryTotalPercent: 10,
      summaryFormat: "json",
    })
    const ctx = makeFakeCtx(storage, () => new Promise(() => undefined))
    const ev: CompactionEvent = {
      sessionID: "ses_hang",
      model: { providerID: "fake", id: "model" },
      messages: makeMessages("hang", 15_000),
      generateTimeoutMs: 40,
    }
    await expect(handleCompaction(ctx, ev)).rejects.toThrow(/timed out/i)
    expect(ev.result).toBeUndefined()
    expect(isCompactionInFlight("ses_hang")).toBe(false)
    expect(getCompactionProgress("ses_hang")).toBeUndefined()
    const st = await loadState(storage, "ses_hang")
    expect(st.attempts).toBe(1)
    expect(st.lastError).toContain("timed out")
    expect(st.lastErrorAt).toBeDefined()
  })

  it("AbortSignal 取消与 null/undefined 模型返回：立即干净退出且不抛 TypeError", async () => {
    const storage = createMemoryStorage()
    await storage.set("settings", {
      models: { model: { contextLimit: 50_000 } },
      summaryBlockPercent: 20,
      summaryTotalPercent: 10,
      summaryFormat: "json",
    })
    const ac = new AbortController()
    ac.abort()
    const ctxAbort = makeFakeCtx(storage, () => new Promise(() => undefined))
    const evAbort: CompactionEvent = {
      sessionID: "ses_abort",
      model: { providerID: "fake", id: "model" },
      messages: makeMessages("abort", 15_000),
      signal: ac.signal,
    }
    await expect(handleCompaction(ctxAbort, evAbort)).rejects.toThrow(/aborted/i)
    expect(isCompactionInFlight("ses_abort")).toBe(false)

    const ctxNull = makeFakeCtx(storage, () => Promise.resolve(null as unknown as { text: string }))
    const evNull: CompactionEvent = {
      sessionID: "ses_null_resp",
      model: { providerID: "fake", id: "model" },
      messages: makeMessages("null", 15_000),
    }
    await expect(handleCompaction(ctxNull, evNull)).rejects.toThrow("session.generate returned no text")
  })

  it("inflight 锁所有权令牌：旧 run 超时后迟到退出，绝不误删新 run 的锁", () => {
    const realNow = Date.now
    try {
      let clock = 1_000_000
      Date.now = () => clock
      const tok1 = acquireCompactionLock("ses_tok")
      expect(tok1).toBeDefined()
      clock += 31 * 60_000
      const tok2 = acquireCompactionLock("ses_tok")
      expect(tok2).toBeDefined()
      expect(tok2).not.toBe(tok1)
      endCompaction("ses_tok", tok1)
      expect(isCompactionInFlight("ses_tok")).toBe(true)
      expect(acquireCompactionLock("ses_tok")).toBeUndefined()
      endCompaction("ses_tok", tok2)
      expect(isCompactionInFlight("ses_tok")).toBe(false)
    } finally {
      Date.now = realNow
    }
  })

  it("极短消息（<= MIN_SUMMARY_CHARS）与空工具壳（{}）：零 LLM 调用，绝不白耗额度", async () => {
    const storage = createMemoryStorage()
    let calls = 0
    const ctx = makeFakeCtx(storage, () => {
      calls += 1
      return Promise.resolve({ text: JSON.stringify(makeSummary("never", 200)) })
    })
    const evShort: CompactionEvent = {
      sessionID: "ses_tiny",
      model: { providerID: "fake", id: "model" },
      messages: [
        { id: "m1", role: "user", content: [{ type: "text", text: "短消息" }] },
        { id: "m2", role: "assistant", content: [{ type: "text", text: "收到" }] },
      ],
    }
    await handleCompaction(ctx, evShort)
    expect(calls).toBe(0)

    const evToolShell: CompactionEvent = {
      sessionID: "ses_shell",
      model: { providerID: "fake", id: "model" },
      messages: [
        { id: "m1", role: "assistant", content: [{ type: "text", text: "[Tool call foo] {}" }] },
        { id: "m2", role: "assistant", content: [{ type: "text", text: "[Tool call bar] []" }] },
      ],
    }
    await handleCompaction(ctx, evToolShell)
    expect(calls).toBe(0)
  })

  it("阶段一失败不泄漏 event.result，孤立 ended 不清 attempts，压不下去的 uncompressible 持久化 distillRounds", async () => {
    const storage = createMemoryStorage()
    await storage.set("settings", {
      models: { model: { contextLimit: 50_000 } },
      summaryBlockPercent: 20,
      summaryTotalPercent: 2,
      recentT1Blocks: 0,
      summaryFormat: "json",
    })
    await saveState(storage, "ses_fail_no_leak", {
      blocks: [longBlock("b1", 1, 1, 2800), longBlock("b2", 1, 2, 2800)],
      attempts: 0,
      phase: 2,
    })
    const ctxFail = makeFakeCtx(storage, () => Promise.reject(new Error("503 upstream down")))
    const evFail: CompactionEvent = {
      sessionID: "ses_fail_no_leak",
      model: { providerID: "fake", id: "model" },
      messages: [],
    }
    await expect(handleCompaction(ctxFail, evFail)).rejects.toThrow(/503/)
    expect(evFail.result).toBeUndefined()

    await saveState(storage, "ses_stray_ended", {
      blocks: [longBlock("b1", 1, 1, 200)],
      attempts: 2,
      phase: 2,
    })
    await handleCompactionEvent(ctxFail, "ended", "ses_stray_ended")
    const afterStray = await loadState(storage, "ses_stray_ended")
    expect(afterStray.attempts).toBe(2)

    await storage.set("settings", {
      models: { model: { contextLimit: 50_000 } },
      summaryBlockPercent: 20,
      summaryTotalPercent: 1,
      recentT1Blocks: 0,
      summaryFormat: "json",
    })
    await saveState(storage, "ses_sticky_brake", {
      blocks: [longBlock("b1", 3, 1, 8000)],
      attempts: 0,
      phase: 2,
    })
    const ctxNoShrink = makeFakeCtx(storage, () =>
      Promise.resolve({ text: JSON.stringify({ candidate: 1, ...makeSummary("barely", 7990) }) }),
    )
    const evBrake: CompactionEvent = {
      sessionID: "ses_sticky_brake",
      model: { providerID: "fake", id: "model" },
      messages: [],
    }
    await handleCompaction(ctxNoShrink, evBrake)
    const afterBrake = await loadState(storage, "ses_sticky_brake")
    expect(afterBrake.phase).toBeUndefined()
    expect(afterBrake.distillRounds).toBe(MAX_DISTILL_ROUNDS)
  })

  it("NTP 时钟回拨保护：now < pendingAt 或 now < lastErrorAt 时绝不永久卡死 blockedByState", () => {
    const future = Date.now() + 3_600_000
    expect(
      blockedByState(
        {
          blocks: [],
          attempts: 3,
          lastError: "offline",
          lastErrorAt: future,
        },
        Date.now(),
      ),
    ).toBe(false)
    expect(
      blockedByState(
        {
          blocks: [],
          attempts: 0,
          pending: longBlock("b1", 1, 1, 200),
          pendingAt: future,
        },
        Date.now(),
      ),
    ).toBe(false)
  })


  it("保留区保护：5 个 T1 且 recentT1Blocks=3 时，单次压缩只合并最老两块，最新 3 个 T1 保持不动", async () => {
    const storage = createMemoryStorage()
    await storage.set("settings", {
      models: { model: { contextLimit: 50_000 } },
      summaryBlockPercent: 20,
      summaryTotalPercent: 1, // 2k 预算，5 个块总和超预算
      recentT1Blocks: 3,
      summaryFormat: "json",
    })
    await saveState(storage, "ses_retention_guard", {
      blocks: [
        longBlock("b1", 1, 1, 3000),
        longBlock("b2", 1, 2, 3000),
        longBlock("b3", 1, 3, 3000),
        longBlock("b4", 1, 4, 3000),
        longBlock("b5", 1, 5, 3000),
      ],
      attempts: 0,
    })

    let calls = 0
    const ctx = makeFakeCtx(storage, () => {
      calls += 1
      // 返回合并后的 T2 块（仍然较大，使总摘要仍略超预算，验证不会继续吞掉 b3/b4/b5）
      return Promise.resolve({ text: JSON.stringify({ candidate: 2, ...makeSummary("t2-ret", 2400) }) })
    })

    const event: CompactionEvent = {
      sessionID: "ses_retention_guard",
      model: { providerID: "fake", id: "model" },
      messages: [],
    }
    await handleCompaction(ctx, event)

    const st = await loadState(storage, "ses_retention_guard")
    expect(calls).toBe(1)
    expect(st.pending?.tier).toBe(2)
    // b1/b2 被合并进 pending T2，最新 3 个 T1 (b3, b4, b5) 完好无损！
    const consumed = new Set(st.pending === undefined ? [] : sourceIdsOf(st.pending))
    const activeT1 = st.blocks.filter((b) => b.tier === 1 && !consumed.has(b.id))
    expect(activeT1.map((b) => b.id)).toEqual(["b3", "b4", "b5"])
  })

  it("连续压缩防陈旧缓存与去重：同 id 块改写/pending 替换不命中旧缓存，commitPending 不产生重复 id", () => {
    const b1 = longBlock("b1", 1, 1, 300)
    const p1 = longBlock("b2", 1, 2, 300)
    const first = renderActiveSummary("ses_cache_fresh", { blocks: [b1], pending: p1 }, {})
    expect(first).toContain("摘要 b2")

    // 同 id pending 内容变化（例如重跑或编辑）必须刷新缓存
    const p1Updated: Block = { ...p1, summary: makeSummary("b2-updated", 300) }
    const second = renderActiveSummary("ses_cache_fresh", { blocks: [b1], pending: p1Updated }, {})
    expect(second).toContain("摘要 b2-updated")
    expect(second).not.toBe(first)

    // 同 id 已落盘块正文被编辑（at 不变）也必须刷新缓存
    const b1Edited: Block = { ...b1, summary: makeSummary("b1-edited", 300) }
    const third = renderActiveSummary("ses_cache_fresh", { blocks: [b1Edited] }, {})
    expect(third).toContain("摘要 b1-edited")

    // commitPending 遇到同 id 已存在时原地替换，绝不制造重复块
    const committed = commitPending({ blocks: [b1], pending: b1Edited, attempts: 1 })
    expect(committed.blocks).toHaveLength(1)
    expect(committed.blocks[0]?.summary.title).toBe("摘要 b1-edited")
    expect(committed.pending).toBeUndefined()
  })

  it("长链路多级锁续期与压缩后 promptTokensFrom 边界：续期不丢锁，completed compaction 截断旧 usage", () => {
    const realNow = Date.now
    try {
      let clock = 5_000_000
      Date.now = () => clock
      const token = acquireCompactionLock("ses_long_chain")
      expect(token).toBeDefined()
      if (token === undefined) return
      // 模拟多级连续压缩每 20 分钟推进一阶段，总耗时 40 分钟超过 30 分钟 TTL
      clock += 20 * 60_000
      expect(refreshCompactionLock("ses_long_chain", token)).toBe(true)
      clock += 20 * 60_000
      expect(isCompactionInFlight("ses_long_chain")).toBe(true)
      expect(acquireCompactionLock("ses_long_chain")).toBeUndefined()
      endCompaction("ses_long_chain", token)
      expect(isCompactionInFlight("ses_long_chain")).toBe(false)
    } finally {
      Date.now = realNow
    }

    // 压缩完成后，压缩前的旧 assistant usage 绝不能再被当成当前 prompt 规模
    const afterCompaction = [
      { type: "assistant", tokens: { input: 120_000, cache: { read: 0, write: 0 } } },
      { type: "compaction", status: "completed", summary: "ok" },
      { type: "user", text: "next" },
    ] as unknown as Parameters<typeof promptTokensFrom>[0]
    expect(promptTokensFrom(afterCompaction)).toBeUndefined()

    // 压缩之后产生的新 assistant usage 正常返回
    const withNewStep = [
      ...afterCompaction,
      { type: "assistant", tokens: { input: 8_000, cache: { read: 2_000, write: 500 } } },
    ] as unknown as Parameters<typeof promptTokensFrom>[0]
    expect(promptTokensFrom(withNewStep)).toBe(10_500)
  })

  it("连续 10 轮压缩长链路 + 重复事件对账：T1/T2/T3 稳定推进、无重复块 id、锁与缓存始终一致", async () => {
    const storage = createMemoryStorage()
    await storage.set("settings", {
      models: { model: { contextLimit: 50_000 } },
      summaryBlockPercent: 20,
      summaryTotalPercent: 2, // 预算约 800 tokens，迫使持续触发多级合并
      recentT1Blocks: 1,
      summaryFormat: "json",
    })

    let roundIndex = 0
    const ctx = makeFakeCtx(storage, ({ prompt }) => {
      roundIndex += 1
      const isMerge = prompt.includes("Merge a PREFIX")
      return Promise.resolve({
        text: JSON.stringify(
          isMerge
            ? { candidate: 2, ...makeSummary(`merge-${String(roundIndex)}`, 120) }
            : makeSummary(`fold-${String(roundIndex)}`, 360),
        ),
      })
    })

    let maxTierSeen = 0
    for (let round = 1; round <= 10; round += 1) {
      const event: CompactionEvent = {
        sessionID: "ses_10_rounds",
        model: { providerID: "fake", id: "model" },
        messages: makeMessages(`r${String(round)}`, 14_000),
      }
      await handleCompaction(ctx, event)
      expect(isCompactionInFlight("ses_10_rounds")).toBe(false)
      expect(event.result?.summary).toBeDefined()
      const producedSummary = event.result?.summary ?? ""

      const afterHook = await loadState(storage, "ses_10_rounds")
      expect(afterHook.lastError).toBeUndefined()
      if (afterHook.pending !== undefined) {
        maxTierSeen = Math.max(maxTierSeen, afterHook.pending.tier)
      }

      // 连续派发两次 completed 事件，验证幂等转正与绝不产生重复块 ID
      const committedCtx = {
        ...ctx,
        session: {
          ...ctx.session,
          context: () => Promise.resolve([{ type: "compaction", status: "completed", summary: producedSummary }]),
        },
      } as unknown as Plugin.Context
      await handleCompactionEvent(committedCtx, "ended", "ses_10_rounds")
      await handleCompactionEvent(committedCtx, "ended", "ses_10_rounds")

      const settled = await loadState(storage, "ses_10_rounds")
      expect(settled.pending).toBeUndefined()
      const ids = settled.blocks.map((b) => b.id)
      expect(new Set(ids).size).toBe(ids.length)
      expect(renderActiveSummary("ses_10_rounds", settled, {})).toBe(producedSummary)
    }

    const finalState = await loadState(storage, "ses_10_rounds")
    expect(finalState.blocks.length).toBeGreaterThan(0)
    expect(maxTierSeen).toBeGreaterThanOrEqual(2)
  })

  it("多级连续压缩中途被 AbortSignal 打断：立即停在已完成阶段不浪费后续调用，恢复后无缝续跑合并", async () => {
    const storage = createMemoryStorage()
    await storage.set("settings", {
      models: { model: { contextLimit: 50_000 } },
      summaryBlockPercent: 20,
      summaryTotalPercent: 1, // 极紧预算，T1 完成后原本会立刻继续合并
      recentT1Blocks: 0,
      summaryFormat: "json",
    })
    await saveState(storage, "ses_abort_mid_chain", {
      blocks: [longBlock("b1", 1, 1, 3000), longBlock("b2", 1, 2, 3000)],
      attempts: 0,
    })

    const controller = new AbortController()
    let calls = 0
    const origSet = storage.set.bind(storage)
    storage.set = async (key, value) => {
      await origSet(key, value)
      // 阶段 1 刚把 T1 pending 落盘完，立刻触发中止信号：阶段 2 合并绝不能再发请求
      if (calls === 1 && key.includes("ses_abort_mid_chain")) {
        controller.abort()
      }
    }
    const ctx = makeFakeCtx(storage, () => {
      calls += 1
      if (calls === 1) {
        return Promise.resolve({ text: JSON.stringify(makeSummary("t1-aborted-after", 260)) })
      }
      return Promise.resolve({ text: JSON.stringify({ candidate: 3, ...makeSummary("t2-resumed", 140) }) })
    })

    const firstEvent: CompactionEvent = {
      sessionID: "ses_abort_mid_chain",
      model: { providerID: "fake", id: "model" },
      messages: makeMessages("abort-pass", 18_000),
      signal: controller.signal,
    }
    await handleCompaction(ctx, firstEvent)
    expect(calls).toBe(1)
    expect(isCompactionInFlight("ses_abort_mid_chain")).toBe(false)

    const afterAbort = await loadState(storage, "ses_abort_mid_chain")
    expect(afterAbort.pending?.tier).toBe(1)
    expect(afterAbort.phase).toBe(2)

    // 恢复后再次触发压缩：无缝接续 phase=2 合并，不重复产块
    const resumeEvent: CompactionEvent = {
      sessionID: "ses_abort_mid_chain",
      model: { providerID: "fake", id: "model" },
      messages: [],
    }
    await handleCompaction(ctx, resumeEvent)
    expect(calls).toBe(2)
    const afterResume = await loadState(storage, "ses_abort_mid_chain")
    expect(afterResume.pending?.tier).toBe(2)
    expect(afterResume.phase).toBeUndefined()
    const ids = [...afterResume.blocks.map((b) => b.id), ...(afterResume.pending ? [afterResume.pending.id] : [])]
    expect(new Set(ids).size).toBe(ids.length)
  })

  it("宿主派发 session.compaction.failed(cancelled) 时（即便未传 event.signal）立即中止在途压缩并清掉侧栏进度条", async () => {
    const storage = createMemoryStorage()
    await storage.set("settings", {
      models: { model: { contextLimit: 50_000 } },
      summaryBlockPercent: 20,
      summaryTotalPercent: 10,
      summaryFormat: "json",
    })

    let generateCalls = 0
    let onGenerateStarted: (() => void) | undefined
    const generateStarted = new Promise<void>((resolve) => {
      onGenerateStarted = resolve
    })
    const ctx = makeFakeCtx(storage, () => {
      generateCalls += 1
      onGenerateStarted?.()
      // 模拟正在进行的模型生成尚未返回，此时用户按 Esc 取消了压缩
      return new Promise(() => undefined)
    })

    const event: CompactionEvent = {
      sessionID: "ses_cancel_live",
      model: { providerID: "fake", id: "model" },
      messages: makeMessages("cancel_live", 15_000),
      generateTimeoutMs: 5_000,
    }

    const compactionPromise = handleCompaction(ctx, event)
    await generateStarted
    expect(generateCalls).toBe(1)
    expect(isCompactionInFlight("ses_cancel_live")).toBe(true)
    expect(getCompactionProgress("ses_cancel_live")?.active).toBe(true)

    // 宿主广播 Compaction · cancelled（对应 session.compaction.failed）
    await handleCompactionEvent(ctx, "failed", "ses_cancel_live", "Compaction cancelled")

    // 侧栏进度条必须立即消失，在途压缩必须在毫秒级中止而非继续偷偷跑完或卡到超时
    expect(getCompactionProgress("ses_cancel_live")).toBeUndefined()
    const outcome = await Promise.race([
      compactionPromise.then(
        () => "resolved",
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      ),
      new Promise<string>((resolve) =>
        setTimeout(() => {
          resolve("still-running")
        }, 300),
      ),
    ])
    expect(outcome).toMatch(/aborted/i)
    expect(isCompactionInFlight("ses_cancel_live")).toBe(false)
    expect(generateCalls).toBe(1)
  })
})
