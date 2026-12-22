import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { Schema } from "effect"
import { afterEach, describe, expect, it } from "vitest"

import { summaryOverBudget } from "../src/compression/auto/budget.ts"
import {
  activeCorrections,
  allCorrectionsPresentInSummary,
  applyPendingCorrections,
  buildCorrectionNotice,
  injectPendingCorrections,
} from "../src/compression/block-correction.ts"
import { editBlock } from "../src/compression/block-edit.ts"
import { handleCompaction, type CompactionEvent } from "../src/compression/compaction.ts"
import { handleCompactionEvent, reconcile } from "../src/compression/events/compaction.ts"
import { toMarkdownSummary } from "../src/compression/markdown.ts"
import { renderAll } from "../src/compression/render.ts"
import type { BabelSummary } from "../src/compression/schema.ts"
import {
  eligibleMessages,
  eligibilityReport,
  isCorrectionMessage,
  olderMessages,
  type MessageLike,
} from "../src/compression/select.ts"
import { clearConfigCache } from "../src/compression/settings.ts"
import {
  commitPending,
  commitPendingCorrections,
  dropPending,
  loadState,
  parseState,
  retryPending,
  saveState,
  withPending,
  type Block,
  type BlockCorrection,
  type State,
  type StorageLike,
} from "../src/compression/state.ts"
import { CONFIG_FILE } from "../src/shared/config-paths.ts"
import { CHECKPOINT_PREFIX, CORRECTION_PREFIX } from "../src/shared/parts.ts"
import { DEFAULT_SETTINGS, resolveForModel } from "../src/shared/settings.ts"

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
  clearConfigCache()
})

function createMemoryStorage(): StorageLike & { readonly directory: string } {
  const directory = mkdtempSync(join(tmpdir(), "cc-correction-"))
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

function babel(title: string, goal: string, body: string): BabelSummary {
  return { format: "babel", title, goal, text: `T=${title}|G=${goal}\n${body}` }
}

function makeBlock(overrides?: Partial<Block>): Block {
  return {
    id: "b1",
    tier: 1,
    height: 1,
    summary: babel("旧标题", "旧目标", "S[auth]:old_behavior"),
    fromId: "m1",
    toId: "m2",
    sourceTokens: 5000,
    summaryTokens: 30,
    at: 1000,
    order: 1,
    ...overrides,
  }
}

function makeMessages(tag: string, chars = 1800): MessageLike[] {
  return [
    {
      id: `${tag}-m1`,
      role: "user",
      content: [{ type: "text", text: `用户问题 ${tag}: ${"x".repeat(chars)}` }],
    },
    {
      id: `${tag}-m2`,
      role: "assistant",
      content: [{ type: "text", text: `助手回复 ${tag}: 完成初步分析。` }],
    },
  ]
}

function paddedBabel(title: string, goal: string, body: string, pad = 240): string {
  return `T=${title}|G=${goal}\n${body}\nS[pad]:${"p".repeat(pad)}`
}

function createMockCtx(options: {
  readonly storage: StorageLike & { readonly directory: string }
  readonly generate?: (input: {
    readonly sessionID?: string
    readonly prompt?: string
    readonly system?: string
  }) => Promise<string>
  readonly contextMessages?: Map<string, readonly unknown[]>
}): Plugin.Context {
  const generateFn =
    options.generate ??
    (() => Promise.resolve(paddedBabel("新折入", "压缩新对话", "S[new]:folded_ok")))
  return {
    location: { directory: options.storage.directory },
    storage: options.storage,
    session: {
      generate: async (input: {
        readonly sessionID?: string
        readonly prompt?: string
        readonly system?: string
      }) => ({
        text: await generateFn(input),
      }),
      context: ({ sessionID }: { readonly sessionID: string }) =>
        Promise.resolve(options.contextMessages?.get(sessionID) ?? []),
      get: () => Promise.resolve(undefined),
      compact: () => Promise.resolve(undefined),
      synthetic: () => Promise.resolve(undefined),
    },
    model: { list: () => Promise.resolve({ data: [] }) },
    provider: { list: () => Promise.resolve([]) },
  } as unknown as Plugin.Context
}

describe("尾部保缓存摘要纠错 (tail block correction)", () => {
  it("tail 模式只写入 pendingCorrections，不改写原 state.blocks", () => {
    const initial: State = { blocks: [makeBlock()], attempts: 0 }
    const out = editBlock({
      state: initial,
      blockID: "b1",
      expectedAt: 1000,
      text: "T=修订标题|G=修订目标\nS[auth]:fixed_behavior",
      blockChars: 20_000,
      totalChars: 20_000,
      render: {},
      mode: "tail",
      now: 2000,
    })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    // 原块保持字节级不变（保护旧 checkpoint 前缀语义）
    expect(out.state.blocks[0]?.summary).toEqual(initial.blocks[0]?.summary)
    expect(out.state.pendingCorrections).toHaveLength(1)
    expect(out.state.pendingCorrections?.[0]).toMatchObject({
      blockID: "b1",
      baseAt: 1000,
      at: 2000,
    })
    expect(out.state.pendingCorrections?.[0]?.summary).toMatchObject({
      format: "babel",
      title: "修订标题",
      goal: "修订目标",
    })
  })

  it("同一块多次 tail 编辑自动去重覆盖；改回原文时自动撤销 pendingCorrections", () => {
    const initial: State = { blocks: [makeBlock()], attempts: 0 }
    const first = editBlock({
      state: initial,
      blockID: "b1",
      expectedAt: 1000,
      text: "T=第一次|G=目标1\nS[auth]:v1",
      blockChars: 20_000,
      totalChars: 20_000,
      render: {},
      mode: "tail",
      now: 2001,
    })
    expect(first.ok).toBe(true)
    if (!first.ok) return

    const second = editBlock({
      state: first.state,
      blockID: "b1",
      expectedAt: 1000,
      text: "T=第二次|G=目标2\nS[auth]:v2",
      blockChars: 20_000,
      totalChars: 20_000,
      render: {},
      mode: "tail",
      now: 2002,
    })
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.state.pendingCorrections).toHaveLength(1)
    expect(second.state.pendingCorrections?.[0]?.summary).toMatchObject({ title: "第二次" })

    // 改回原文 -> 自动清空该块的纠错记录
    const reverted = editBlock({
      state: second.state,
      blockID: "b1",
      expectedAt: 1000,
      text: "T=旧标题|G=旧目标\nS[auth]:old_behavior",
      blockChars: 20_000,
      totalChars: 20_000,
      render: {},
      mode: "tail",
      now: 2003,
    })
    expect(reverted.ok).toBe(true)
    if (!reverted.ok) return
    expect(reverted.state.pendingCorrections).toBeUndefined()
  })

  it("inplace 编辑同一块会清掉该块的旧 pendingCorrections，但保留其他块的纠错", () => {
    const b1 = makeBlock({ id: "b1", at: 1000, order: 1 })
    const b2 = makeBlock({ id: "b2", at: 2000, order: 2, summary: babel("块2", "目标2", "S[b2]:old") })
    const s0: State = { blocks: [b1, b2], attempts: 0 }

    const s1 = editBlock({
      state: s0,
      blockID: "b1",
      expectedAt: 1000,
      text: "T=块1尾追|G=目标1\nS[b1]:tail",
      blockChars: 20_000,
      totalChars: 20_000,
      render: {},
      mode: "tail",
    })
    expect(s1.ok).toBe(true)
    if (!s1.ok) return

    const s2 = editBlock({
      state: s1.state,
      blockID: "b2",
      expectedAt: 2000,
      text: "T=块2尾追|G=目标2\nS[b2]:tail",
      blockChars: 20_000,
      totalChars: 20_000,
      render: {},
      mode: "tail",
    })
    expect(s2.ok).toBe(true)
    if (!s2.ok) return
    expect(s2.state.pendingCorrections).toHaveLength(2)

    const s3 = editBlock({
      state: s2.state,
      blockID: "b1",
      expectedAt: 1000,
      text: "T=块1原地|G=目标1\nS[b1]:inplace",
      blockChars: 20_000,
      totalChars: 20_000,
      render: {},
      mode: "inplace",
    })
    expect(s3.ok).toBe(true)
    if (!s3.ok) return
    expect(s3.state.blocks[0]?.summary).toMatchObject({ title: "块1原地" })
    expect(s3.state.pendingCorrections?.map((item) => item.blockID)).toEqual(["b2"])
  })

  it("tail 模式完整遵守所有校验规则（超预算 / compacting / merged / stale / badHeader）", () => {
    const b1 = makeBlock()
    const base = {
      state: { blocks: [b1], attempts: 0 } satisfies State,
      blockID: "b1",
      expectedAt: 1000,
      text: "T=新|G=新\nS[x]:ok",
      blockChars: 20_000,
      totalChars: 20_000,
      render: {},
      mode: "tail" as const,
    }
    expect(editBlock({ ...base, totalChars: 1 })).toMatchObject({ ok: false, code: "chainBudget" })
    expect(editBlock({ ...base, expectedAt: 999 })).toEqual({ ok: false, code: "stale" })
    expect(editBlock({ ...base, text: "无头部" })).toEqual({ ok: false, code: "badHeader" })
    expect(
      editBlock({
        ...base,
        state: { blocks: [b1], pending: makeBlock({ id: "b2", order: 2 }), attempts: 0 },
      }),
    ).toEqual({ ok: false, code: "compacting" })
    const parent = makeBlock({ id: "b2", tier: 2, height: 2, order: 1, sourceBlockIds: ["b1"] })
    expect(editBlock({ ...base, state: { blocks: [b1, parent], attempts: 0 } })).toEqual({
      ok: false,
      code: "merged",
    })
  })

  it("尾部注入严格保持前缀字节不变、幂等、跳过子代理，且 select.ts 永不将其折入新 T1", async () => {
    const storage = createMemoryStorage()
    const ctx = createMockCtx({ storage })
    const b1 = makeBlock({ id: "b1", at: 1000, order: 1 })
    const b2 = makeBlock({ id: "b2", at: 2000, order: 2, summary: babel("块2", "目标2", "S[b2]:old") })
    // 故意倒序放入 pendingCorrections，验证输出按 order 稳定排序
    const state: State = {
      blocks: [b1, b2],
      attempts: 0,
      pendingCorrections: [
        { blockID: "b2", baseAt: 2000, summary: babel("块2新", "目标2", "S[b2]:new"), summaryTokens: 20, at: 3000 },
        { blockID: "b1", baseAt: 1000, summary: babel("块1新", "目标1", "S[b1]:new"), summaryTokens: 20, at: 3001 },
      ],
    }
    await saveState(storage, "ses_cache", state)

    const prefixMessages: MessageLike[] = [
      { id: "cp1", role: "user", content: [{ type: "text", text: `${CHECKPOINT_PREFIX}\n<summary>old</summary>` }] },
      { id: "u1", role: "user", content: [{ type: "text", text: "你好" }] },
      { id: "a1", role: "assistant", content: [{ type: "text", text: "在的" }] },
      { id: "u2", role: "user", content: [{ type: "text", text: "继续" }] },
    ]
    const beforePrefixSnapshot = JSON.stringify(prefixMessages)

    // 子代理跳过
    const subNotice = await injectPendingCorrections({
      ctx,
      sessionID: "ses_cache",
      messages: prefixMessages,
      isSubagent: true,
    })
    expect(subNotice).toBeUndefined()
    expect(prefixMessages).toHaveLength(4)

    // 主会话尾部注入
    const notice = await injectPendingCorrections({
      ctx,
      sessionID: "ses_cache",
      messages: prefixMessages,
    })
    expect(notice).toBeDefined()
    expect(notice?.startsWith(CORRECTION_PREFIX)).toBe(true)
    expect(notice?.indexOf("#b1")).toBeLessThan(notice?.indexOf("#b2") ?? -1)
    expect(prefixMessages).toHaveLength(5)
    // 前缀 4 条消息 100% 字节级一致（零 KV-Cache 失效）
    expect(JSON.stringify(prefixMessages.slice(0, 4))).toBe(beforePrefixSnapshot)

    // 幂等：重复注入不会追加第二条
    const second = await injectPendingCorrections({
      ctx,
      sessionID: "ses_cache",
      messages: prefixMessages,
    })
    expect(second).toBeUndefined()
    expect(prefixMessages).toHaveLength(5)

    // select.ts 识别并过滤尾部纠错消息，绝不重复折入 T1
    const tailMsg = prefixMessages[4]
    expect(tailMsg).toBeDefined()
    if (tailMsg === undefined) return
    expect(isCorrectionMessage(tailMsg)).toBe(true)
    expect(olderMessages(prefixMessages).some((msg) => isCorrectionMessage(msg))).toBe(false)
    const withTrailingUser: MessageLike[] = [
      ...prefixMessages,
      { id: "u3", role: "user", content: [{ type: "text", text: "下一句" }] },
    ]
    expect(eligibleMessages(withTrailingUser).some((msg) => isCorrectionMessage(msg))).toBe(false)
  })

  it("parseState 持久化和清洗：丢弃坏项/不匹配 baseAt/已落盘合并块，但保留被 uncommitted pending 引用的纠错", () => {
    const b1 = makeBlock({ id: "b1", at: 1000, order: 1 })
    const b2 = makeBlock({ id: "b2", at: 2000, order: 2 })
    const committedMerged = makeBlock({
      id: "b3",
      tier: 2,
      height: 2,
      at: 3000,
      order: 1,
      sourceBlockIds: ["b2"],
    })
    const pendingMergeB1 = makeBlock({
      id: "b4",
      tier: 2,
      height: 2,
      at: 4000,
      order: 1,
      sourceBlockIds: ["b1"],
    })

    const raw = {
      blocks: [b1, b2, committedMerged],
      pending: pendingMergeB1,
      attempts: 0,
      pendingCorrections: [
        // 合法且只被 uncommitted pending 引用 -> 必须保留！
        { blockID: "b1", baseAt: 1000, summary: babel("改1", "目标1", "S[b1]:v1"), summaryTokens: 10, at: 5000 },
        // 同 blockID 较新项 -> 覆盖前一条
        { blockID: "b1", baseAt: 1000, summary: babel("改2", "目标1", "S[b1]:v2"), summaryTokens: 12, at: 5001 },
        // b2 已被已落盘的 b3 合并 -> 丢弃
        { blockID: "b2", baseAt: 2000, summary: babel("已合并", "目标", "S[b2]:x"), summaryTokens: 10, at: 5002 },
        // baseAt 不匹配 -> 丢弃
        { blockID: "b1", baseAt: 9999, summary: babel("错版本", "目标", "S[b1]:bad"), summaryTokens: 10, at: 5003 },
        // 不存在的块 -> 丢弃
        { blockID: "b99", baseAt: 1000, summary: babel("无", "无", "S[x]:x"), summaryTokens: 10, at: 5004 },
        // 损坏项 -> 丢弃
        { blockID: "", baseAt: -1, summaryTokens: 0, at: 1 },
      ],
    }

    const parsed = parseState(raw)
    expect(parsed.pendingCorrections).toHaveLength(1)
    expect(parsed.pendingCorrections?.[0]?.blockID).toBe("b1")
    expect(parsed.pendingCorrections?.[0]?.summary).toMatchObject({ title: "改2" })
  })

  it("下一次压缩真正把 pendingCorrections 合入摘要，并在 compaction.ended 确认后才清除", async () => {
    const storage = createMemoryStorage()
    const contextMessages = new Map<string, readonly unknown[]>()
    const ctx = createMockCtx({
      storage,
      contextMessages,
      generate: () => Promise.resolve(paddedBabel("新块T1", "折入新对话", "S[turn]:newly_folded_fact")),
    })
    const b1 = makeBlock({ id: "b1", at: 1000, order: 1 })
    const edited = editBlock({
      state: { blocks: [b1], attempts: 0 },
      blockID: "b1",
      expectedAt: 1000,
      text: "T=已纠错b1|G=真实目标\nS[auth]:corrected_truth",
      blockChars: 20_000,
      totalChars: 20_000,
      render: {},
      mode: "tail",
    })
    expect(edited.ok).toBe(true)
    if (!edited.ok) return
    await saveState(storage, "ses_next", edited.state)

    const event: CompactionEvent = {
      sessionID: "ses_next",
      messages: makeMessages("next"),
      model: { providerID: "test", id: "m1" },
    }
    await handleCompaction(ctx, event)

    expect(event.result).toBeDefined()
    expect(event.result?.summary).toContain("corrected_truth")
    expect(event.result?.summary).not.toContain("old_behavior")
    expect(event.result?.summary).toContain("newly_folded_fact")
    expect(event.result?.metadata).toMatchObject({ appliedCorrections: ["b1"] })

    // compaction.ended 尚未到达前，pendingCorrections 必须仍在（防止宿主崩溃丢纠错）
    const beforeEnded = await loadState(storage, "ses_next")
    expect(beforeEnded.pending?.id).toBe("b2")
    expect(beforeEnded.pendingCorrections).toHaveLength(1)

    // 宿主确认新 checkpoint 落盘
    contextMessages.set("ses_next", [
      { type: "compaction", status: "completed", summary: event.result?.summary ?? "" },
    ])
    await handleCompactionEvent(ctx, "ended", "ses_next")

    const afterEnded = await loadState(storage, "ses_next")
    expect(afterEnded.pending).toBeUndefined()
    expect(afterEnded.pendingCorrections).toBeUndefined()
    expect(afterEnded.blocks.find((item) => item.id === "b1")?.summary).toMatchObject({
      title: "已纠错b1",
    })
    expect(renderAll(afterEnded.blocks)).toContain("corrected_truth")
  })

  it("多级合并（Stage 1 + Stage 2 T1→T2）喂给蒸馏模型的是纠错后的正文", async () => {
    const storage = createMemoryStorage()
    // 调低 summaryTotalPercent 且构造足够长的块，迫使 Stage 1 折入后立刻触发 Stage 2 合并
    await storage.set("settings", {
      models: { m1: { contextLimit: 50_000 } },
      summaryBlockPercent: 20,
      summaryTotalPercent: 2,
      recentT1Blocks: 0,
      summaryFormat: "babel",
    })
    const seenPrompts: string[] = []
    let callCount = 0
    const contextMessages = new Map<string, readonly unknown[]>()
    const ctx = createMockCtx({
      storage,
      contextMessages,
      generate: ({ prompt }) => {
        callCount += 1
        seenPrompts.push(prompt ?? "")
        if (callCount === 1) {
          return Promise.resolve(paddedBabel("新增T1", "新轮", "S[new]:folded_stage1", 2500))
        }
        return Promise.resolve(`c=3\n${paddedBabel("合并T2", "整合真相", "S[merged]:kept_corrected_truth", 220)}`)
      },
    })

    const b1 = makeBlock({
      id: "b1",
      at: 1000,
      order: 1,
      sourceTokens: 10_000,
      summary: babel("旧b1", "旧目标", `S[auth]:old_wrong_fact_${"o".repeat(3500)}`),
    })
    const b2 = makeBlock({
      id: "b2",
      at: 2000,
      order: 2,
      sourceTokens: 10_000,
      summary: babel("旧b2", "旧目标2", `S[db]:stable_fact_${"d".repeat(3500)}`),
    })
    const edited = editBlock({
      state: { blocks: [b1, b2], attempts: 0 },
      blockID: "b1",
      expectedAt: 1000,
      text: `T=新b1|G=新目标\nS[auth]:brand_new_truth_${"k".repeat(3500)}`,
      blockChars: 20_000,
      totalChars: 20_000,
      render: {},
      mode: "tail",
    })
    expect(edited.ok).toBe(true)
    if (!edited.ok) return
    await saveState(storage, "ses_merge", edited.state)

    const event: CompactionEvent = {
      sessionID: "ses_merge",
      messages: makeMessages("merge", 12_000),
      model: { providerID: "test", id: "m1" },
    }
    await handleCompaction(ctx, event)

    expect(callCount).toBeGreaterThanOrEqual(2)
    // Stage 2 合并 prompt 中必须看到 brand_new_truth，绝不能是 old_wrong_fact
    const mergePrompt = seenPrompts[1] ?? ""
    expect(mergePrompt).toContain("brand_new_truth")
    expect(mergePrompt).not.toContain("old_wrong_fact")

    contextMessages.set("ses_merge", [
      { type: "compaction", status: "completed", summary: event.result?.summary ?? "" },
    ])
    await handleCompactionEvent(ctx, "ended", "ses_merge")
    const finalState = await loadState(storage, "ses_merge")
    expect(finalState.pendingCorrections).toBeUndefined()
    expect(finalState.pending).toBeUndefined()
  })

  it("纯纠错压缩（无新原文）+ 迟到旧 compaction.ended 竞态：绝不误清未落盘的新纠错", async () => {
    const storage = createMemoryStorage()
    const contextMessages = new Map<string, readonly unknown[]>()
    const ctx = createMockCtx({ storage, contextMessages })
    const b1 = makeBlock({ id: "b1", at: 1000, order: 1 })
    const edited = editBlock({
      state: { blocks: [b1], attempts: 0 },
      blockID: "b1",
      expectedAt: 1000,
      text: "T=纯纠错标题|G=纯纠错目标\nS[auth]:pure_correction_truth",
      blockChars: 20_000,
      totalChars: 20_000,
      render: {},
      mode: "tail",
    })
    expect(edited.ok).toBe(true)
    if (!edited.ok) return
    await saveState(storage, "ses_pure", edited.state)

    // 1. 先来一条编辑前的迟到 compaction.ended（旧 checkpoint 不含 pure_correction_truth）
    const oldCheckpoint = renderAll([b1])
    contextMessages.set("ses_pure", [
      { type: "compaction", status: "completed", summary: oldCheckpoint },
    ])
    await handleCompactionEvent(ctx, "ended", "ses_pure")

    const afterStale = await loadState(storage, "ses_pure")
    expect(afterStale.pendingCorrections).toHaveLength(1)
    expect(afterStale.blocks[0]?.summary).toEqual(b1.summary)

    // 2. 执行无新原文的纯纠错压缩
    const event: CompactionEvent = {
      sessionID: "ses_pure",
      messages: [],
      model: { providerID: "test", id: "m1" },
    }
    await handleCompaction(ctx, event)
    expect(event.result?.summary).toContain("pure_correction_truth")
    expect(event.result?.summary).not.toContain("old_behavior")

    // 宿主崩溃模拟（compaction.ended 还没来）：state.blocks 仍保持原样，pendingCorrections 仍在
    const beforeConfirm = await loadState(storage, "ses_pure")
    expect(beforeConfirm.blocks[0]?.summary).toEqual(b1.summary)
    expect(beforeConfirm.pendingCorrections).toHaveLength(1)

    // 3. 真正的 compaction.ended 到达（包含纠错后正文）-> 正式转正并清除 pendingCorrections
    contextMessages.set("ses_pure", [
      { type: "compaction", status: "completed", summary: event.result?.summary ?? "" },
    ])
    await handleCompactionEvent(ctx, "ended", "ses_pure")

    const afterConfirm = await loadState(storage, "ses_pure")
    expect(afterConfirm.pendingCorrections).toBeUndefined()
    expect(afterConfirm.blocks[0]?.summary).toMatchObject({ title: "纯纠错标题" })
  })

  it("压缩中途失败（Stage 1 失败 / Stage 2 失败 / 宿主崩溃未落盘）全部正确保护或回收 pendingCorrections", async () => {
    const storage = createMemoryStorage()
    const contextMessages = new Map<string, readonly unknown[]>()

    // 场景 A：Stage 1 刚开始就网络异常抛错
    const failCtx = createMockCtx({
      storage,
      contextMessages,
      generate: () => Promise.reject(new Error("network reset during stage 1")),
    })
    const b1 = makeBlock({ id: "b1", at: 1000, order: 1 })
    const edited = editBlock({
      state: { blocks: [b1], attempts: 0 },
      blockID: "b1",
      expectedAt: 1000,
      text: "T=保底纠错|G=不丢\nS[auth]:must_survive_failure",
      blockChars: 20_000,
      totalChars: 20_000,
      render: {},
      mode: "tail",
    })
    expect(edited.ok).toBe(true)
    if (!edited.ok) return
    await saveState(storage, "ses_fail_s1", edited.state)

    const evFail: CompactionEvent = {
      sessionID: "ses_fail_s1",
      messages: makeMessages("fail1"),
      model: { providerID: "test", id: "m1" },
    }
    await expect(handleCompaction(failCtx, evFail)).rejects.toThrow("network reset during stage 1")
    expect(evFail.result).toBeUndefined()

    // 触发 compaction.failed（内部走 dropPending / retryPending）
    await handleCompactionEvent(failCtx, "failed", "ses_fail_s1", "network reset during stage 1")
    const afterFail = await loadState(storage, "ses_fail_s1")
    expect(afterFail.blocks[0]?.summary).toEqual(b1.summary)
    expect(afterFail.pendingCorrections).toHaveLength(1)
    expect(afterFail.pendingCorrections?.[0]?.summary).toMatchObject({ title: "保底纠错" })

    // 失败后下一轮对话仍然能在尾部注入纠错！
    const msgs: MessageLike[] = [{ id: "u1", role: "user", content: [{ type: "text", text: "继续" }] }]
    const injected = await injectPendingCorrections({ ctx: failCtx, sessionID: "ses_fail_s1", messages: msgs })
    expect(injected).toContain("must_survive_failure")

    // 场景 B：Stage 1 成功落盘 pending，但宿主在写 checkpoint 前崩溃 -> reconcile 丢弃 pending 但保留 pendingCorrections
    const okCtx = createMockCtx({
      storage,
      contextMessages,
      generate: () => Promise.resolve(paddedBabel("未落盘T1", "崩溃前", "S[crash]:orphan_t1")),
    })
    await saveState(storage, "ses_crash", edited.state)
    const evCrash: CompactionEvent = {
      sessionID: "ses_crash",
      messages: makeMessages("crash"),
      model: { providerID: "test", id: "m1" },
    }
    await handleCompaction(okCtx, evCrash)
    // 宿主崩溃：session.context 里只有旧 checkpoint，没有 b2
    contextMessages.set("ses_crash", [
      { type: "compaction", status: "completed", summary: renderAll([b1]) },
    ])
    const crashedState = await loadState(storage, "ses_crash")
    expect(crashedState.pending?.id).toBe("b2")
    const reconciled = await reconcile(okCtx, "ses_crash", crashedState)
    expect(reconciled.pending).toBeUndefined()
    expect(reconciled.pendingCorrections).toHaveLength(1)
    expect(reconciled.pendingCorrections?.[0]?.summary).toMatchObject({ title: "保底纠错" })

    // 场景 C：Stage 1 成功、Stage 2 合并中途失败 -> 回收 Stage 1 + 纠错成果并返回有效摘要
    await storage.set("settings", {
      models: { m1: { contextLimit: 50_000 } },
      summaryBlockPercent: 20,
      summaryTotalPercent: 2,
      recentT1Blocks: 0,
      summaryFormat: "babel",
    })
    let stage = 0
    const halfFailCtx = createMockCtx({
      storage,
      contextMessages,
      generate: () => {
        stage += 1
        if (stage === 1) return Promise.resolve(paddedBabel("阶段1成功", "折入", "S[s1]:stage1_done", 2500))
        return Promise.reject(new Error("stage 2 upstream 503"))
      },
    })
    const bigB1 = makeBlock({
      id: "b1",
      at: 1000,
      order: 1,
      sourceTokens: 10_000,
      summary: babel("旧b1", "目标", `S[a]:${"o".repeat(3500)}`),
    })
    const bigB2 = makeBlock({
      id: "b2",
      at: 2000,
      order: 2,
      sourceTokens: 10_000,
      summary: babel("旧b2", "目标", `S[b]:${"d".repeat(3500)}`),
    })
    const editedBig = editBlock({
      state: { blocks: [bigB1, bigB2], attempts: 0 },
      blockID: "b1",
      expectedAt: 1000,
      text: `T=半途纠错|G=目标\nS[a]:halfway_truth_${"h".repeat(3500)}`,
      blockChars: 20_000,
      totalChars: 20_000,
      render: {},
      mode: "tail",
    })
    expect(editedBig.ok).toBe(true)
    if (!editedBig.ok) return
    await saveState(storage, "ses_half_fail", editedBig.state)

    const evHalf: CompactionEvent = {
      sessionID: "ses_half_fail",
      messages: makeMessages("half", 12_000),
      model: { providerID: "test", id: "m1" },
    }
    await handleCompaction(halfFailCtx, evHalf)
    // Stage 1 成果和纠错都必须保留在返回的摘要中
    expect(evHalf.result?.summary).toContain("halfway_truth")
    expect(evHalf.result?.metadata).toMatchObject({ partialError: "stage 2 upstream 503" })

    // compaction.ended 确认 Stage 1 的 b3 落盘后，清除 pendingCorrections
    contextMessages.set("ses_half_fail", [
      { type: "compaction", status: "completed", summary: evHalf.result?.summary ?? "" },
    ])
    await handleCompactionEvent(halfFailCtx, "ended", "ses_half_fail")
    const afterHalf = await loadState(storage, "ses_half_fail")
    expect(afterHalf.pending).toBeUndefined()
    expect(afterHalf.pendingCorrections).toBeUndefined()
    expect(renderAll(afterHalf.blocks)).toContain("halfway_truth")
  })

  it("多会话严格隔离：同 blockID 并发纠错、一个失败一个成功，绝不串会话", async () => {
    const storage = createMemoryStorage()
    const contextMessages = new Map<string, readonly unknown[]>()
    const b1 = makeBlock({ id: "b1", at: 1000, order: 1 })

    const editA = editBlock({
      state: { blocks: [b1], attempts: 0 },
      blockID: "b1",
      expectedAt: 1000,
      text: "T=会话A真相|G=目标A\nS[sess]:ONLY_IN_SESSION_A",
      blockChars: 20_000,
      totalChars: 20_000,
      render: {},
      mode: "tail",
    })
    const editB = editBlock({
      state: { blocks: [b1], attempts: 0 },
      blockID: "b1",
      expectedAt: 1000,
      text: "T=会话B真相|G=目标B\nS[sess]:ONLY_IN_SESSION_B",
      blockChars: 20_000,
      totalChars: 20_000,
      render: {},
      mode: "tail",
    })
    expect(editA.ok && editB.ok).toBe(true)
    if (!editA.ok || !editB.ok) return

    await saveState(storage, "ses_A", editA.state)
    await saveState(storage, "ses_B", editB.state)
    await saveState(storage, "ses_C", { blocks: [b1], attempts: 0 })

    // 分别注入：A 只见 A，B 只见 B，C 什么都不注入
    const ctx = createMockCtx({
      storage,
      contextMessages,
      generate: ({ sessionID }) => {
        if (sessionID === "ses_A") return Promise.reject(new Error("session A boom"))
        return Promise.resolve(paddedBabel("会话B新T1", "目标B", "S[b]:ok_b"))
      },
    })
    const msgsA: MessageLike[] = [{ id: "a1", role: "user", content: [{ type: "text", text: "hi A" }] }]
    const msgsB: MessageLike[] = [{ id: "b1", role: "user", content: [{ type: "text", text: "hi B" }] }]
    const msgsC: MessageLike[] = [{ id: "c1", role: "user", content: [{ type: "text", text: "hi C" }] }]

    const [nA, nB, nC] = await Promise.all([
      injectPendingCorrections({ ctx, sessionID: "ses_A", messages: msgsA }),
      injectPendingCorrections({ ctx, sessionID: "ses_B", messages: msgsB }),
      injectPendingCorrections({ ctx, sessionID: "ses_C", messages: msgsC }),
    ])
    expect(nA).toContain("ONLY_IN_SESSION_A")
    expect(nA).not.toContain("ONLY_IN_SESSION_B")
    expect(nB).toContain("ONLY_IN_SESSION_B")
    expect(nB).not.toContain("ONLY_IN_SESSION_A")
    expect(nC).toBeUndefined()

    // 并发压缩：A 失败，B 成功
    const evA: CompactionEvent = {
      sessionID: "ses_A",
      messages: makeMessages("failA"),
      model: { providerID: "test", id: "m1" },
    }
    const evB: CompactionEvent = {
      sessionID: "ses_B",
      messages: makeMessages("okB"),
      model: { providerID: "test", id: "m1" },
    }
    const [resA, resB] = await Promise.allSettled([
      handleCompaction(ctx, evA),
      handleCompaction(ctx, evB),
    ])
    expect(resA.status).toBe("rejected")
    expect(resB.status).toBe("fulfilled")
    expect(evB.result?.summary).toContain("ONLY_IN_SESSION_B")
    expect(evB.result?.summary).not.toContain("ONLY_IN_SESSION_A")

    contextMessages.set("ses_B", [
      { type: "compaction", status: "completed", summary: evB.result?.summary ?? "" },
    ])
    await handleCompactionEvent(ctx, "ended", "ses_B")
    await handleCompactionEvent(ctx, "failed", "ses_A", "session A boom")

    const finalA = await loadState(storage, "ses_A")
    const finalB = await loadState(storage, "ses_B")
    const finalC = await loadState(storage, "ses_C")
    // A 失败 -> pendingCorrections 仍完好
    expect(finalA.pendingCorrections).toHaveLength(1)
    expect(finalA.pendingCorrections?.[0]?.summary).toMatchObject({ title: "会话A真相" })
    // B 成功 -> pendingCorrections 已合入并清除
    expect(finalB.pendingCorrections).toBeUndefined()
    expect(renderAll(finalB.blocks)).toContain("ONLY_IN_SESSION_B")
    // C 完全未受影响
    expect(finalC.pendingCorrections).toBeUndefined()
    expect(renderAll(finalC.blocks)).toContain("old_behavior")
  })

  it("state 转换函数（withPending / dropPending / retryPending / commitPending）与辅助函数一致性", () => {
    const b1 = makeBlock({ id: "b1", at: 1000, order: 1 })
    const corr: BlockCorrection = {
      blockID: "b1",
      baseAt: 1000,
      summary: babel("修正", "目标", "S[x]:fixed"),
      summaryTokens: 15,
      at: 2000,
    }
    const b2 = makeBlock({ id: "b2", at: 3000, order: 2 })
    const s0: State = { blocks: [b1], pendingCorrections: [corr], phase: 2, attempts: 0 }

    const sPending = withPending(s0, b2)
    expect(sPending.pendingCorrections).toEqual([corr])

    const sDropped = dropPending(sPending, "compact start failed")
    expect(sDropped.pending).toBeUndefined()
    expect(sDropped.pendingCorrections).toEqual([corr])

    const sRetried = retryPending(sPending, "merge failed")
    expect(sRetried.pending).toBeUndefined()
    expect(sRetried.pendingCorrections).toEqual([corr])

    const sCommitted = commitPending(sPending)
    expect(sCommitted.pending).toBeUndefined()
    expect(sCommitted.pendingCorrections).toBeUndefined()
    expect(sCommitted.blocks.find((item) => item.id === "b1")?.summary).toEqual(corr.summary)
    expect(sCommitted.blocks.find((item) => item.id === "b2")).toEqual(b2)

    expect(activeCorrections([b1], [corr])).toHaveLength(1)
    expect(applyPendingCorrections([b1], [corr]).appliedIds).toEqual(["b1"])
    expect(buildCorrectionNotice([b1], [corr])).toContain("S[x]:fixed")
    const rendered = renderAll(applyPendingCorrections([b1], [corr]).blocks)
    expect(allCorrectionsPresentInSummary(rendered, [b1], [corr])).toBe(true)
    expect(allCorrectionsPresentInSummary(renderAll([b1]), [b1], [corr])).toBe(false)
  })

  it("回归：overlayCorrections 遇到同块 [有效, 过期baseAt] 不得丢弃有效纠错，且 commitPendingCorrections 清除旧 lastError", () => {
    const b1 = makeBlock({ id: "b1", at: 1000, order: 1 })
    const valid: BlockCorrection = {
      blockID: "b1",
      baseAt: 1000,
      summary: babel("有效纠错", "目标", "S[x]:valid_truth"),
      summaryTokens: 12,
      at: 2000,
    }
    const stale: BlockCorrection = {
      blockID: "b1",
      baseAt: 500,
      summary: babel("过期纠错", "目标", "S[x]:stale_truth"),
      summaryTokens: 12,
      at: 2001,
    }
    const s0: State = {
      blocks: [b1],
      pendingCorrections: [valid, stale],
      attempts: 2,
      lastError: "old error",
      lastErrorAt: 1500,
    }
    const committed = commitPendingCorrections(s0)
    expect(committed.blocks[0]?.summary).toEqual(valid.summary)
    expect(committed.pendingCorrections).toBeUndefined()
    expect(committed.lastError).toBeUndefined()
    expect(committed.lastErrorAt).toBeUndefined()
    expect(committed.attempts).toBe(0)
  })

  it("回归：allCorrectionsPresentInSummary 精确比对块正文，删除尾部内容不会被旧摘要子串误判命中，且无有效纠错返回 false", () => {
    const orig = makeBlock({
      id: "b1",
      at: 1000,
      order: 1,
      summary: toMarkdownSummary("# Title\n\n## Goal\nA\n\n## Facts\n- wrong_fact"),
    })
    const shortened: BlockCorrection = {
      blockID: "b1",
      baseAt: 1000,
      summary: toMarkdownSummary("# Title\n\n## Goal\nA"),
      summaryTokens: 10,
      at: 2000,
    }
    const oldCheckpoint = renderAll([orig])
    // 旧摘要包含 "# Title\n\n## Goal\nA" 作为子串，但块正文并不相等 -> 必须返回 false
    expect(allCorrectionsPresentInSummary(oldCheckpoint, [orig], [shortened])).toBe(false)
    const newCheckpoint = renderAll(applyPendingCorrections([orig], [shortened]).blocks)
    expect(allCorrectionsPresentInSummary(newCheckpoint, [orig], [shortened])).toBe(true)
    // 无有效纠错时返回 false（防止空转重置计数器）
    expect(allCorrectionsPresentInSummary(oldCheckpoint, [orig], [])).toBe(false)
  })

  it("回归：reconcile 在宿主崩溃重启后可自动恢复已落盘的纯纠错压缩", async () => {
    const storage = createMemoryStorage()
    const b1 = makeBlock({ id: "b1", at: 1000, order: 1 })
    const edited = editBlock({
      state: { blocks: [b1], attempts: 0 },
      blockID: "b1",
      expectedAt: 1000,
      text: "T=重启恢复|G=目标\nS[r]:recovered_after_crash",
      blockChars: 20_000,
      totalChars: 20_000,
      render: {},
      mode: "tail",
    })
    expect(edited.ok).toBe(true)
    if (!edited.ok) return
    const landedSummary = renderAll(applyPendingCorrections(edited.state.blocks, edited.state.pendingCorrections).blocks)
    const contextMessages = new Map<string, readonly unknown[]>([
      ["ses_rec", [{ type: "compaction", status: "completed", summary: landedSummary }]],
    ])
    const ctx = createMockCtx({ storage, contextMessages })
    const reconciled = await reconcile(ctx, "ses_rec", edited.state)
    expect(reconciled.pendingCorrections).toBeUndefined()
    expect(reconciled.blocks[0]?.summary).toMatchObject({ title: "重启恢复" })
  })

  it("回归：Stage 1 断点落盘不提前覆写 state.blocks，宿主中途崩溃回滚后仍与旧 checkpoint 一致", async () => {
    const storage = createMemoryStorage()
    const contextMessages = new Map<string, readonly unknown[]>()
    const ctx = createMockCtx({
      storage,
      contextMessages,
      generate: () => Promise.resolve(paddedBabel("新T1", "目标", "S[t1]:new_turn")),
    })
    const b1 = makeBlock({ id: "b1", at: 1000, order: 1 })
    const edited = editBlock({
      state: { blocks: [b1], attempts: 0 },
      blockID: "b1",
      expectedAt: 1000,
      text: "T=原子性纠错|G=目标\nS[atom]:must_not_mutate_early",
      blockChars: 20_000,
      totalChars: 20_000,
      render: {},
      mode: "tail",
    })
    expect(edited.ok).toBe(true)
    if (!edited.ok) return
    await saveState(storage, "ses_atom", edited.state)

    const ev: CompactionEvent = {
      sessionID: "ses_atom",
      messages: makeMessages("atom"),
      model: { providerID: "test", id: "m1" },
    }
    await handleCompaction(ctx, ev)
    expect(ev.result?.summary).toContain("must_not_mutate_early")

    // compaction.ended 尚未到达时，磁盘上 state.blocks 仍必须保持旧 b1，pendingCorrections 完好
    const midState = await loadState(storage, "ses_atom")
    expect(midState.blocks[0]?.summary).toEqual(b1.summary)
    expect(midState.pendingCorrections).toHaveLength(1)

    // 模拟宿主崩溃（旧 checkpoint 仍在，新 pending 未落盘）-> reconcile 回滚 pending，保留原始 b1 与 pendingCorrections
    contextMessages.set("ses_atom", [{ type: "compaction", status: "completed", summary: renderAll([b1]) }])
    const rolledBack = await reconcile(ctx, "ses_atom", midState)
    expect(rolledBack.pending).toBeUndefined()
    expect(rolledBack.blocks[0]?.summary).toEqual(b1.summary)
    expect(rolledBack.pendingCorrections).toHaveLength(1)
  })

  it("回归：injectPendingCorrections 通过 synthetic 暴露原始提示词给用户，且 select.ts 忽略纠错消息不把它当 lastUser", async () => {
    const storage = createMemoryStorage()
    const syntheticCalls: { readonly text?: string; readonly description?: string }[] = []
    const ctx = createMockCtx({ storage })
    ;(ctx.session as unknown as { synthetic: (arg: { text?: string; description?: string }) => Promise<void> }).synthetic = (
      arg,
    ) => {
      syntheticCalls.push(arg)
      return Promise.resolve()
    }
    const b1 = makeBlock({ id: "b1", at: 1000, order: 1 })
    const edited = editBlock({
      state: { blocks: [b1], attempts: 0 },
      blockID: "b1",
      expectedAt: 1000,
      text: "T=可见提示词|G=目标\nS[vis]:raw_prompt_visible",
      blockChars: 20_000,
      totalChars: 20_000,
      render: {},
      mode: "tail",
    })
    expect(edited.ok).toBe(true)
    if (!edited.ok) return
    await saveState(storage, "ses_vis", edited.state)

    const msgs: MessageLike[] = [
      { id: "u1", role: "user", content: [{ type: "text", text: "第一轮" }] },
      { id: "a1", role: "assistant", content: [{ type: "text", text: "收到" }] },
    ]
    const notice = await injectPendingCorrections({ ctx, sessionID: "ses_vis", messages: msgs })
    expect(notice).toContain("raw_prompt_visible")
    expect(syntheticCalls).toHaveLength(1)
    // description 必须与发给模型的 text 逐字一致
    expect(syntheticCalls[0]?.description).toBe(notice)
    expect(syntheticCalls[0]?.text).toBe(notice)

    // 尾部注入的 [summary-correction] 绝不能被当成 lastUser，否则会把当前轮 u1/a1 误判成可压缩旧历史
    expect(eligibleMessages(msgs)).toEqual([])
    expect(eligibilityReport(msgs).hasCompletedTurn).toBe(false)

    // 普通用户消息只提到 [summary-correction] 前缀（不含完整头）不会被误判为插件注入消息
    const userDiscussingPrefix: MessageLike = {
      id: "u2",
      role: "user",
      content: [{ type: "text", text: `${CORRECTION_PREFIX} 这个标记是什么意思？` }],
    }
    expect(isCorrectionMessage(userDiscussingPrefix)).toBe(false)
    expect(olderMessages([userDiscussingPrefix])).toHaveLength(1)
  })

  it("回归：summaryOverBudget 计入 pendingCorrections，且 Markdown CRLF 改回原文自动撤销纠错", () => {
    const mdBlock = makeBlock({
      id: "b1",
      at: 1000,
      order: 1,
      sourceTokens: 20_000,
      summary: toMarkdownSummary("# 标题\n\n第一行\n第二行"),
    })
    const edited = editBlock({
      state: { blocks: [mdBlock], attempts: 0 },
      blockID: "b1",
      expectedAt: 1000,
      text: `# 标题\n\n${"长内容".repeat(2500)}`,
      blockChars: 50_000,
      totalChars: 50_000,
      render: {},
      mode: "tail",
    })
    expect(edited.ok).toBe(true)
    if (!edited.ok) return

    const settings = resolveForModel(
      { ...DEFAULT_SETTINGS, summaryTotalPercent: 2 },
      { providerID: "test", id: "m1" },
    )
    expect(summaryOverBudget("ses_budget", { blocks: [mdBlock], attempts: 0 }, settings, 50_000)).toBe(false)
    expect(summaryOverBudget("ses_budget", edited.state, settings, 50_000)).toBe(true)

    // Windows CRLF 改回原文 -> cleanMarkdown 归一后自动清除 pendingCorrections
    const reverted = editBlock({
      state: edited.state,
      blockID: "b1",
      expectedAt: 1000,
      text: "# 标题\r\n\r\n第一行\r\n第二行",
      blockChars: 50_000,
      totalChars: 50_000,
      render: {},
      mode: "tail",
    })
    expect(reverted.ok).toBe(true)
    if (!reverted.ok) return
    expect(reverted.state.pendingCorrections).toBeUndefined()
  })
})
