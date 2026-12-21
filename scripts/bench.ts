#!/usr/bin/env bun
/**
 * compressed-context 可复现性能、内存、磁盘、网络与结构基准脚本。
 *
 * 输入：可选 `--out <jsonPath>` 将指标落盘，可选 `--compare <baselineJsonPath>` 输出对比表。
 * 输出：stdout JSON 指标（或对比报告）。
 * 预期：零外部网络依赖，确定性输入，优化前后直接复跑可复现全部收益。
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"

import plugin from "../src/index.ts"
import { rememberPromptTokens } from "../src/compression/auto.ts"
import { dropTracker } from "../src/compression/cache-drops.ts"
import {
  cacheDropBodiesKey,
  cacheDropsKey,
  flushAllCacheHistorySamples,
  loadCacheHistory,
  loadCacheDropBodies,
  loadCacheHistoryLight,
  recordCacheHistoryStep,
  saveCacheHistory,
} from "../src/compression/cache-history.ts"
import { clearDeletedSessions } from "../src/compression/deleted-sessions.ts"
import { HANDLED_EVENT_TYPES, isHandledEventType } from "../src/compression/events.ts"
import { clearConfigCache } from "../src/compression/settings.ts"
import { cacheHistoryKey, cacheSamplesKey } from "../src/shared/cache.ts"
import { diffRequests } from "../src/shared/cache-drops.ts"
import {
  addAppendedText,
  bucketize,
  clearTokenCaches,
  countText,
  estimateBuckets,
  estimateCategories,
  estimateContext,
  tokenBucketCacheStats,
} from "../src/shared/tokens.ts"
import { checkLatestVersion } from "../src/shared/update.ts"
import { diffLines } from "../src/shared/line-diff.ts"
import { accumulateBuckets, emptyBuckets } from "../src/shared/tokens-buckets.ts"
import { collectBuckets } from "../src/shared/tokens-collect.ts"
import { openTranscriptSearchDb } from "../src/compression/transcript-db.ts"
import { renderBrailleChart } from "../src/tui/chart/cache-chart.ts"

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx] ?? 0
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function buildConversation(turns: number): {
  system: { type: "text"; text: string }[]
  tools: Record<string, { description: string; input: unknown }>
  messages: MessageLike[]
} {
  const system = [
    {
      type: "text" as const,
      text: "You are a helpful coding assistant. ".repeat(120) + "请遵循严格的类型检查与测试规范。".repeat(80),
    },
  ]
  const tools: Record<string, { description: string; input: unknown }> = {}
  for (let i = 0; i < 16; i += 1) {
    tools[`tool_action_${i}`] = {
      description: `Execute workspace operation ${i} with camelCaseIdentifier and structured parameters.`,
      input: {
        type: "object",
        properties: {
          filePath: { type: "string" },
          lineStart: { type: "number" },
          lineEnd: { type: "number" },
          pattern: { type: "string" },
        },
      },
    }
  }
  const messages: MessageLike[] = []
  for (let i = 0; i < turns; i += 1) {
    messages.push({
      role: "user",
      content: [
        {
          type: "text",
          text: `Turn ${i}: 分析 src/compression/auto.ts 中的上下文预算计算逻辑，检查 camelCaseSymbolName${i} 与 123456789 边界情况。`.repeat(6),
        },
      ],
    })
    messages.push({
      role: "assistant",
      content: [
        {
          type: "tool-call",
          name: "read_file",
          input: { path: `src/module_${i % 10}.ts`, startLine: 1, endLine: 200 },
        },
        {
          type: "tool-result",
          name: "read_file",
          result: {
            content: [
              {
                type: "text",
                text: `export function processRecord${i}(inputRecord: Record<string, unknown>): number {\n  const totalCount = Object.keys(inputRecord).length + ${i};\n  return totalCount * 42;\n}\n`.repeat(14),
              },
            ],
          },
        },
        {
          type: "text",
          text: `已完成第 ${i} 轮排查，发现缓存键与窗口写入逻辑存在优化空间。`.repeat(5),
        },
      ],
    })
  }
  return { system, tools, messages }
}

function measureStructure(rootDir: string): {
  srcFiles: number
  maxLines: number
  filesOver450Lines: number
  over450List: { file: string; lines: number }[]
  tuiBundleBytes: number
} {
  const srcRoot = join(rootDir, "src")
  const files: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) files.push(full)
    }
  }
  walk(srcRoot)

  let maxLines = 0
  const over450List: { file: string; lines: number }[] = []
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split(/\r?\n/).length
    if (lines > maxLines) maxLines = lines
    if (lines > 450) {
      over450List.push({ file: file.slice(rootDir.length + 1).replaceAll("\\", "/"), lines })
    }
  }
  over450List.sort((a, b) => b.lines - a.lines)
  let tuiBundleBytes = 0
  try {
    tuiBundleBytes = statSync(join(rootDir, "dist", "tui.js")).size
  } catch {
    tuiBundleBytes = 0
  }
  return {
    srcFiles: files.length,
    maxLines,
    filesOver450Lines: over450List.length,
    over450List,
    tuiBundleBytes,
  }
}

async function runBench() {
  const repoRoot = resolve(import.meta.dir, "..")
  const tempDir = mkdtempSync(join(tmpdir(), "cc-bench-"))
  mkdirSync(join(tempDir, ".opencode"), { recursive: true })
  writeFileSync(
    join(tempDir, ".opencode", "compressed-context.json"),
    JSON.stringify({
      autoCompress: true,
      triggerPercent: 80,
      cacheDropsEnabled: false,
      nudgeGrowthTokens: 200000,
    }),
  )

  try {
    // 1. Token 估算微基准（20 轮 180KB+ 中英代码混合）
    const conv = buildConversation(30)
    const bigText = conv.messages
      .flatMap((m) => m.content.map((p) => (typeof p.text === "string" ? p.text : "")))
      .join("\n")
    // 预热
    estimateCategories(conv)
    estimateBuckets(conv)
    countText(bigText)

    const tokenTimes: number[] = []
    const t0Token = performance.now()
    for (let i = 0; i < 20; i += 1) {
      const s = performance.now()
      estimateCategories(conv)
      estimateBuckets(conv)
      countText(bigText)
      tokenTimes.push(performance.now() - s)
    }
    const tokenTotalMs = performance.now() - t0Token
    tokenTimes.sort((a, b) => a - b)

    // 2. Cache Drop Diff 微基准（两份 ~140KB 上游 JSON 请求体）
    const baseMessages = Array.from({ length: 45 }, (_, idx) => ({
      role: idx % 2 === 0 ? "user" : "assistant",
      content: `Message block ${idx}: ` + "const value = computeHash(payload); // 中文注释内容\n".repeat(45),
    }))
    const prevReq = JSON.stringify({
      model: "claude-sonnet",
      system: "System prompt instructions. ".repeat(100),
      tools: Object.entries(conv.tools).map(([name, def]) => ({ name, ...def })),
      messages: baseMessages,
    })
    const nextMessages = baseMessages.slice()
    nextMessages[30] = {
      role: "user",
      content: baseMessages[30]!.content + " CHANGED_SEGMENT_MARKER",
    }
    const nextReq = JSON.stringify({
      model: "claude-sonnet",
      system: "System prompt instructions. ".repeat(100),
      tools: Object.entries(conv.tools).map(([name, def]) => ({ name, ...def })),
      messages: nextMessages,
    })
    diffRequests(prevReq, nextReq) // 预热
    const diffTimes: number[] = []
    for (let i = 0; i < 15; i += 1) {
      const s = performance.now()
      diffRequests(prevReq, nextReq)
      diffTimes.push(performance.now() - s)
    }
    diffTimes.sort((a, b) => a - b)

    // 3. 完整插件 setup + 50 次 context 钩子热路径 + 20 次 statsGet RPC
    const storeMap = new Map<string, unknown>()
    const counters = {
      storageGet: 0,
      storageSet: 0,
      storageSetBytes: 0,
      sessionGet: 0,
      sessionContext: 0,
      sessionUpdate: 0,
      modelList: 0,
    }
    const hooks = new Map<string, ((event: unknown) => Promise<void>)[]>()
    let rpcHandlers: Record<string, (input: unknown) => Promise<unknown>> = {}
    let sessionMetadata: Record<string, unknown> = {}
    // 输入：插件实际传给 event.subscribe 的选项；输出：供 eventFiltering 段核对宿主过滤是否生效。
    let eventSubscribeTypes: readonly string[] | undefined
    let eventSubscribeSignalIsAbortSignal = false

    const ctx = {
      location: { directory: tempDir },
      storage: {
        async get(key: string) {
          counters.storageGet += 1
          return storeMap.get(key)
        },
        async set(key: string, value: unknown) {
          counters.storageSet += 1
          counters.storageSetBytes += JSON.stringify(value).length
          storeMap.set(key, value)
        },
        async remove(key: string) {
          storeMap.delete(key)
        },
        async scan() {
          return { entries: [] }
        },
      },
      session: {
        async get({ sessionID }: { sessionID: string }) {
          counters.sessionGet += 1
          return {
            id: sessionID,
            location: { directory: tempDir },
            model: { providerID: "anthropic", id: "claude-sonnet" },
            metadata: sessionMetadata,
          }
        },
        async context() {
          counters.sessionContext += 1
          return [
            {
              id: "m_u1",
              type: "user",
              text: "hello world",
            },
            {
              id: "m_a1",
              type: "assistant",
              model: { providerID: "anthropic", id: "claude-sonnet" },
              tokens: { input: 5000, output: 200, reasoning: 0, cache: { read: 45000, write: 0 } },
              content: [{ type: "text", text: "ok" }],
            },
          ]
        },
        async update({ metadata }: { sessionID: string; metadata?: Record<string, unknown> }) {
          counters.sessionUpdate += 1
          if (metadata !== undefined) sessionMetadata = metadata
        },
        async compact() {
          return undefined
        },
        async hook(name: string, fn: (event: unknown) => Promise<void>) {
          const list = hooks.get(name) ?? []
          list.push(fn)
          hooks.set(name, list)
          return {
            async dispose() {
              const cur = hooks.get(name) ?? []
              const idx = cur.indexOf(fn)
              if (idx >= 0) cur.splice(idx, 1)
              if (cur.length === 0) hooks.delete(name)
              else hooks.set(name, cur)
            },
          }
        },
      },
      model: {
        async list() {
          counters.modelList += 1
          return {
            data: [{ providerID: "anthropic", id: "claude-sonnet", limit: { context: 200_000, output: 8_192 } }],
          }
        },
      },
      tool: {
        async transform() {
          return { async dispose() {} }
        },
        async reload() {},
      },
      rpc: {
        async register(_def: unknown, handlers: Record<string, (input: unknown) => Promise<unknown>>) {
          rpcHandlers = handlers
          return {
            events: { async emit() {} },
            async dispose() {},
          }
        },
      },
      event: {
        subscribe(options: { signal: AbortSignal; types?: readonly string[] }) {
          eventSubscribeTypes = options.types
          eventSubscribeSignalIsAbortSignal = options.signal instanceof AbortSignal
          const { signal } = options
          return {
            async *[Symbol.asyncIterator]() {
              await new Promise<void>((resolveWait) => {
                if (signal.aborted) resolveWait()
                else signal.addEventListener("abort", () => resolveWait(), { once: true })
              })
            },
          }
        },
      },
    }

    clearConfigCache()
    const cleanup = await plugin.setup(ctx as never)
    const httpHooksRegisteredWhenDisabled =
      (hooks.get("http.request")?.length ?? 0) + (hooks.get("http.response")?.length ?? 0)

    // 重置初始化计数，只统计热路径 40 次 context 请求
    Object.assign(counters, {
      storageGet: 0,
      storageSet: 0,
      storageSetBytes: 0,
      sessionGet: 0,
      sessionContext: 0,
      sessionUpdate: 0,
      modelList: 0,
    })

    const ctxHooks = hooks.get("context") ?? []
    const ctxTimes: number[] = []
    for (let i = 0; i < 40; i += 1) {
      const s = performance.now()
      const event = {
        sessionID: "ses_bench",
        model: { providerID: "anthropic", id: "claude-sonnet" },
        system: conv.system,
        tools: { ...conv.tools },
        messages: [...conv.messages],
      }
      for (const fn of ctxHooks) await fn(event)
      ctxTimes.push(performance.now() - s)
    }
    ctxTimes.sort((a, b) => a - b)
    const contextCounters = { ...counters }

    // 同一个 40 次 context 基准: 预置最近 step 的真实 prompt, 验证热路径不再读 session.context。
    Object.assign(counters, {
      storageGet: 0,
      storageSet: 0,
      storageSetBytes: 0,
      sessionGet: 0,
      sessionContext: 0,
      sessionUpdate: 0,
      modelList: 0,
    })
    rememberPromptTokens(ctx as never, "ses_bench", {
      input: 50_000,
      cache: { read: 0, write: 0 },
    })
    const cachedTimes: number[] = []
    for (let i = 0; i < 40; i += 1) {
      const s = performance.now()
      const event = {
        sessionID: "ses_bench",
        model: { providerID: "anthropic", id: "claude-sonnet" },
        system: conv.system,
        tools: { ...conv.tools },
        messages: [...conv.messages],
      }
      for (const fn of ctxHooks) await fn(event)
      cachedTimes.push(performance.now() - s)
    }
    cachedTimes.sort((a, b) => a - b)
    const cachedContextCounters = { ...counters }

    // 4. 20 次只读 statsGet RPC（无上下文变化）
    Object.assign(counters, {
      storageGet: 0,
      storageSet: 0,
      storageSetBytes: 0,
      sessionGet: 0,
      sessionContext: 0,
      sessionUpdate: 0,
      modelList: 0,
    })
    const statsStart = performance.now()
    for (let i = 0; i < 20; i += 1) {
      await rpcHandlers["statsGet"]?.({ sessionID: "ses_bench" })
    }
    const statsMs = performance.now() - statsStart
    const statsCounters = { ...counters }

    await cleanup?.()

    // 5. CacheHistory 写放大基准：先生成 10 条带 ~100KB 报文的 drop，再跑 30 次普通无 drop step
    const dropDir = mkdtempSync(join(tmpdir(), "cc-bench-drops-"))
    let chMs = 0
    let chFlushMs = 0
    let chBeforeFlush = { get: 0, set: 0, setBytes: 0 }
    let chAfterFlush = { get: 0, set: 0, setBytes: 0 }
    try {
    mkdirSync(join(dropDir, ".opencode"), { recursive: true })
    writeFileSync(
      join(dropDir, ".opencode", "compressed-context.json"),
      JSON.stringify({ cacheDropsEnabled: true, cacheDropsThreshold: 10, cacheDropsMaxRecords: 100 }),
    )
    const chStore = new Map<string, unknown>()
    const chCounters = { get: 0, set: 0, setBytes: 0 }
    const chCtx = {
      location: { directory: dropDir },
      storage: {
        async get(key: string) {
          chCounters.get += 1
          return chStore.get(key)
        },
        async set(key: string, value: unknown) {
          chCounters.set += 1
          chCounters.setBytes += JSON.stringify(value).length
          chStore.set(key, value)
        },
        async remove(key: string) {
          chStore.delete(key)
        },
      },
      session: {
        async get() {
          return undefined
        },
        async context() {
          return []
        },
      },
    }
    const tracker = dropTracker()
    tracker.forget("ses_drop")
    const largePayloadA = JSON.stringify({ model: "m", system: "A".repeat(45_000), messages: [{ role: "user", content: "B".repeat(45_000) }] })
    const largePayloadB = JSON.stringify({ model: "m", system: "C".repeat(45_000), messages: [{ role: "user", content: "D".repeat(45_000) }] })
    for (let i = 0; i < 10; i += 1) {
      tracker.capture("ses_drop", { body: largePayloadA, at: i * 2 + 1, kind: "primary" })
      await recordCacheHistoryStep(chCtx as never, "ses_drop", {
        messageID: `seed_hi_${i}`,
        tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 900, write: 0 } },
      })
      tracker.capture("ses_drop", { body: largePayloadB, at: i * 2 + 2, kind: "primary" })
      await recordCacheHistoryStep(chCtx as never, "ses_drop", {
        messageID: `seed_lo_${i}`,
        tokens: { input: 800, output: 10, reasoning: 0, cache: { read: 200, write: 0 } },
      })
    }
    // 重置计数，测 30 次正常高命中 step（无新 drop）
    chCounters.get = 0
    chCounters.set = 0
    chCounters.setBytes = 0
    const chStart = performance.now()
    for (let i = 0; i < 30; i += 1) {
      tracker.capture("ses_drop", { body: largePayloadB, at: 1000 + i, kind: "primary" })
      await recordCacheHistoryStep(chCtx as never, "ses_drop", {
        messageID: `steady_${i}`,
        tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 950, write: 0 } },
      })
    }
    chMs = performance.now() - chStart
    // 稳态写入应全部留在内存；显式 flush 一次才落盘。
    chBeforeFlush = { get: chCounters.get, set: chCounters.set, setBytes: chCounters.setBytes }
    const flushStart = performance.now()
    await flushAllCacheHistorySamples(chCtx.storage as never)
    chFlushMs = performance.now() - flushStart
    chAfterFlush = { get: chCounters.get, set: chCounters.set, setBytes: chCounters.setBytes }
    } finally {
      dropTracker().forget("ses_drop")
      rmSync(dropDir, { recursive: true, force: true })
    }

    // 5c. Nudge 增量估算：追加一条提醒不应重新全量扫描整个上下文。
    const measuredFull = estimateContext({ system: conv.system, tools: conv.tools, messages: conv.messages })
    const nudgeText = "[context] 自动压缩提醒：上下文已接近预算，请尽快整理。".repeat(4)
    const appendedMessage: MessageLike = { role: "user", content: [{ type: "text", text: nudgeText }] }
    const fullTimes: number[] = []
    const deltaTimes: number[] = []
    for (let i = 0; i < 20; i += 1) {
      const fullStart = performance.now()
      estimateContext({ system: conv.system, tools: conv.tools, messages: [...conv.messages, appendedMessage] })
      fullTimes.push(performance.now() - fullStart)
      const deltaStart = performance.now()
      addAppendedText(measuredFull, nudgeText)
      deltaTimes.push(performance.now() - deltaStart)
    }
    fullTimes.sort((a, b) => a - b)
    deltaTimes.sort((a, b) => a - b)
    const fullTotal = estimateContext({
      system: conv.system,
      tools: conv.tools,
      messages: [...conv.messages, appendedMessage],
    })
    const deltaTotal = addAppendedText(measuredFull, nudgeText)
    const incrementalEquivalent =
      fullTotal.categories.text === deltaTotal.categories.text &&
      JSON.stringify(fullTotal.buckets) === JSON.stringify(deltaTotal.buckets)

    // 5d. Wave 2A 重复场景：同一上下文重复估算 30 次应命中文本桶缓存；
    // 同一条 drops 历史重复保存 10 次时，已落盘报文不应每轮重写（只剩元数据写入）。
    clearTokenCaches()
    const estimateRepeatStart = performance.now()
    for (let i = 0; i < 30; i += 1) {
      estimateContext({ system: conv.system, tools: conv.tools, messages: conv.messages })
    }
    const estimateContextRepeat30Ms = performance.now() - estimateRepeatStart
    const estimateRepeatCacheStats = tokenBucketCacheStats()

    const splitRepeatStore = new Map<string, unknown>()
    const splitRepeatCounters = { get: 0, set: 0, setBytes: 0 }
    const splitRepeatStorage = {
      async get(key: string) {
        splitRepeatCounters.get += 1
        return splitRepeatStore.get(key)
      },
      async set(key: string, value: unknown) {
        splitRepeatCounters.set += 1
        splitRepeatCounters.setBytes += JSON.stringify(value).length
        splitRepeatStore.set(key, value)
      },
      async remove(key: string) {
        splitRepeatStore.delete(key)
      },
    }
    const splitHistory: CacheHistory = {
      v: 2,
      samples: [{ messageID: "split-repeat-msg", at: 1, input: 100, output: 10, cached: 90, hitRate: 90 }],
      drops: [0, 1, 2].map((index) => ({
        messageID: `split-repeat-drop-${index}`,
        at: index + 1,
        prevMessageID: "split-repeat-msg",
        prompt: 1_000,
        hit: 400,
        hitRate: 40,
        prevPrompt: 1_000,
        prevHit: 900,
        prevHitRate: 90,
        dropPp: 50,
        cause: "system" as const,
        bodies: { body: "B".repeat(50_000), previousBody: "P".repeat(50_000) },
      })),
    }
    const splitFirstStart = performance.now()
    await saveCacheHistory(splitRepeatStorage as never, "ses_split_repeat", splitHistory)
    const splitDropsFirstSaveMs = performance.now() - splitFirstStart
    const splitDropsFirstSetBytes = splitRepeatCounters.setBytes
    splitRepeatCounters.get = 0
    splitRepeatCounters.set = 0
    splitRepeatCounters.setBytes = 0
    const splitRepeatStart = performance.now()
    for (let i = 0; i < 10; i += 1) {
      await saveCacheHistory(splitRepeatStorage as never, "ses_split_repeat", splitHistory)
    }
    const splitDropsRepeatMs = performance.now() - splitRepeatStart
    const splitDropsRepeatCounters = { ...splitRepeatCounters }

    // 6. 网络请求：5 并发 + 3 连续 update 检查
    let fetchCalls = 0
    const fakeFetch = async () => {
      fetchCalls += 1
      await new Promise((r) => setTimeout(r, 15))
      return new Response(JSON.stringify({ version: "0.8.3" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    await Promise.all(
      Array.from({ length: 5 }, () =>
        checkLatestVersion({
          currentVersion: "0.8.3",
          packageName: "compressed-context",
          registryUrl: "https://bench.invalid",
          fetcher: fakeFetch,
        }),
      ),
    )
    for (let i = 0; i < 3; i += 1) {
      await checkLatestVersion({
        currentVersion: "0.8.3",
        packageName: "compressed-context",
        registryUrl: "https://bench.invalid",
        fetcher: fakeFetch,
      })
    }

    // 7. 内存有界性：dropTracker 灌入 200 个独立会话的 50KB 报文
    const memTracker = dropTracker()
    const sample50k = "x".repeat(50_000)
    for (let i = 0; i < 200; i += 1) {
      memTracker.capture(`mem_ses_${i}`, { body: sample50k, at: i, kind: "primary" })
      memTracker.consume(`mem_ses_${i}`, `msg_${i}`)
    }
    const dropTrackerRetainedEntries = memTracker.size()
    for (let i = 0; i < 200; i += 1) memTracker.forget(`mem_ses_${i}`)

    // 8. TUI 冷启动：同一份数据，旧路径读整个 history，新路径只读 samples + 元数据。
    const legacyBody = "A".repeat(4_000_000)
    const currentBody = "B".repeat(4_000_000)
    const coldBodies = { body: currentBody, previousBody: legacyBody }
    const coldSamples: CacheSample[] = [
      { messageID: "cold-msg", at: 1, input: 1_000, output: 10, cached: 900, hitRate: 90 },
    ]
    const coldDrop = {
      messageID: "cold-drop",
      at: 2,
      prevMessageID: "cold-msg",
      prompt: 1_000,
      hit: 400,
      hitRate: 40,
      prevPrompt: 1_000,
      prevHit: 900,
      prevHitRate: 90,
      dropPp: 50,
      cause: "system" as const,
    }
    const legacyHistory = { v: 2, samples: coldSamples, drops: [{ ...coldDrop, bodies: coldBodies }] }
    const legacyChars = JSON.stringify(legacyHistory).length
    const legacyMap = new Map<string, unknown>([[cacheHistoryKey("ses_cold"), legacyHistory]])
    const legacyRead = { chars: 0, gets: 0 }
    const legacyStorage = {
      async get(key: string) {
        legacyRead.gets += 1
        if (key === cacheHistoryKey("ses_cold")) legacyRead.chars += legacyChars
        return legacyMap.get(key)
      },
      async set() {},
      async remove() {},
    }
    const oldStart = performance.now()
    const oldHistory = await loadCacheHistory(legacyStorage as never, "ses_cold")
    const oldMs = performance.now() - oldStart

    const splitMap = new Map<string, unknown>([
      [cacheSamplesKey("ses_cold"), coldSamples],
      [cacheDropsKey("ses_cold"), [coldDrop]],
      [cacheDropBodiesKey("ses_cold", "cold-drop"), coldBodies],
    ])
    const splitRead = { chars: 0, gets: 0 }
    const splitStorage = {
      async get(key: string) {
        splitRead.gets += 1
        const value = splitMap.get(key)
        if (value !== undefined) splitRead.chars += JSON.stringify(value).length
        return value
      },
      async set() {},
      async remove() {},
    }
    const newStart = performance.now()
    const coldHistory = await loadCacheHistoryLight(splitStorage as never, "ses_cold")
    const newMs = performance.now() - newStart
    const newPathRead = { chars: splitRead.chars, gets: splitRead.gets }
    const bodyStart = performance.now()
    const oneBody = await loadCacheDropBodies(splitStorage as never, "ses_cold", "cold-drop")
    const bodyMs = performance.now() - bodyStart

    // 9. 宿主事件过滤：核对 subscribe 实际收到的 types，并测 isHandledEventType 热路径成本。
    const filterProbeTypes: readonly string[] = [...HANDLED_EVENT_TYPES, "session.created", "session.step.started"]
    const filterStart = performance.now()
    let filterHits = 0
    for (let i = 0; i < 10_000; i += 1) {
      const probe = filterProbeTypes[i % filterProbeTypes.length] ?? ""
      if (isHandledEventType(probe)) filterHits += 1
    }
    const filterMs = performance.now() - filterStart
    const subscribeTypesMatchHandled =
      eventSubscribeTypes !== undefined &&
      eventSubscribeTypes.length === HANDLED_EVENT_TYPES.length &&
      eventSubscribeTypes.every((type, index) => type === HANDLED_EVENT_TYPES[index])

    const structure = measureStructure(repoRoot)

    const report = {
      repo: "compressed-context",
      measuredAt: new Date().toISOString(),
      tokenBench: {
        totalMs: round(tokenTotalMs),
        avgMs: round(tokenTimes.reduce((a, b) => a + b, 0) / tokenTimes.length),
        p95Ms: round(percentile(tokenTimes, 95)),
      },
      cacheDropDiffBench: {
        avgMs: round(diffTimes.reduce((a, b) => a + b, 0) / diffTimes.length),
        p95Ms: round(percentile(diffTimes, 95)),
      },
      contextHook40: {
        httpHooksRegisteredWhenDisabled,
        avgMs: round(ctxTimes.reduce((a, b) => a + b, 0) / ctxTimes.length),
        p95Ms: round(percentile(ctxTimes, 95)),
        storageGet: contextCounters.storageGet,
        storageSet: contextCounters.storageSet,
        storageSetBytes: contextCounters.storageSetBytes,
        sessionGet: contextCounters.sessionGet,
        sessionContext: contextCounters.sessionContext,
        sessionUpdate: contextCounters.sessionUpdate,
      },
      contextHook40Cached: {
        avgMs: round(cachedTimes.reduce((a, b) => a + b, 0) / cachedTimes.length),
        p95Ms: round(percentile(cachedTimes, 95)),
        storageGet: cachedContextCounters.storageGet,
        storageSet: cachedContextCounters.storageSet,
        sessionGet: cachedContextCounters.sessionGet,
        sessionContext: cachedContextCounters.sessionContext,
      },
      statsGet20: {
        totalMs: round(statsMs),
        sessionGet: statsCounters.sessionGet,
        sessionUpdate: statsCounters.sessionUpdate,
      },
      cacheHistory30SteadySteps: {
        totalMs: round(chMs),
        storageGet: chBeforeFlush.get,
        storageSet: chBeforeFlush.set,
        storageSetBytes: chBeforeFlush.setBytes,
        flushMs: round(chFlushMs),
        storageGetAfterFlush: chAfterFlush.get,
        storageSetAfterFlush: chAfterFlush.set,
        storageSetBytesAfterFlush: chAfterFlush.setBytes,
      },
      nudgeIncrementalEstimate: {
        fullAvgMs: round(fullTimes.reduce((a, b) => a + b, 0) / fullTimes.length),
        fullP95Ms: round(percentile(fullTimes, 95)),
        deltaAvgMs: round(deltaTimes.reduce((a, b) => a + b, 0) / deltaTimes.length),
        deltaP95Ms: round(percentile(deltaTimes, 95)),
        equivalent: incrementalEquivalent,
      },
      estimateContextRepeat30: {
        totalMs: round(estimateContextRepeat30Ms),
        avgMs: round(estimateContextRepeat30Ms / 30),
        cacheHits: estimateRepeatCacheStats.hits,
        cacheMisses: estimateRepeatCacheStats.misses,
        cacheEntries: estimateRepeatCacheStats.entries,
        cacheChars: estimateRepeatCacheStats.chars,
      },
      splitDropsRepeat: {
        firstSaveMs: round(splitDropsFirstSaveMs),
        firstSetBytes: splitDropsFirstSetBytes,
        repeat10TotalMs: round(splitDropsRepeatMs),
        repeatAvgMs: round(splitDropsRepeatMs / 10),
        repeatStorageSet: splitDropsRepeatCounters.set,
        repeatSetBytes: splitDropsRepeatCounters.setBytes,
      },
      updateCheck8Calls: {
        networkFetchCalls: fetchCalls,
      },
      memoryBounds: {
        dropTrackerRetainedAfter200Sessions: dropTrackerRetainedEntries,
      },
      coldTuiPath: {
        legacyHistoryChars: legacyChars,
        oldPathMs: round(oldMs),
        oldPathReadChars: legacyRead.chars,
        oldPathStorageGets: legacyRead.gets,
        oldPathSamples: oldHistory.samples.length,
        oldPathDrops: oldHistory.drops.length,
        newPathMs: round(newMs),
        newPathReadChars: newPathRead.chars,
        newPathStorageGets: newPathRead.gets,
        newPathSamples: coldHistory.samples.length,
        newPathDrops: coldHistory.drops.length,
        bodyReadMs: round(bodyMs),
        bodyChars: oneBody?.body?.length ?? 0,
      },
      structure: {
        srcFiles: structure.srcFiles,
        maxLines: structure.maxLines,
        filesOver450Lines: structure.filesOver450Lines,
        tuiBundleBytes: structure.tuiBundleBytes,
      },
      eventFiltering: {
        handledEventTypes: [...HANDLED_EVENT_TYPES],
        handledEventTypeCount: HANDLED_EVENT_TYPES.length,
        subscribeTypesPassed: eventSubscribeTypes === undefined ? [] : [...eventSubscribeTypes],
        subscribeTypesMatchHandled,
        subscribeSignalIsAbortSignal: eventSubscribeSignalIsAbortSignal,
        isHandledCheck10000Ms: round(filterMs),
        isHandledProbeHits: filterHits,
      },
    }

    const args = process.argv.slice(2)
    const outIdx = args.indexOf("--out")
    if (outIdx >= 0 && args[outIdx + 1] !== undefined) {
      writeFileSync(args[outIdx + 1]!, JSON.stringify(report, null, 2))
    }
    console.log(JSON.stringify(report, null, 2))
  } finally {
    clearDeletedSessions()
    clearConfigCache()
    rmSync(tempDir, { recursive: true, force: true })
  }
}

/** 输入：无；输出：重复执行次数下单次平均耗时（毫秒，含一次预热）。 */
function timeAvgMs(iters: number, fn: () => void): number {
  fn()
  const start = performance.now()
  for (let i = 0; i < iters; i += 1) fn()
  return (performance.now() - start) / iters
}

/**
 * 微基准断言模式（`--assert`）：只测四条热路径与一份真实规模的上下文估算，
 * 每项同时做结果正确性校验与宽松耗时上限断言，防止数量级回退混进来。
 * 输出：stdout JSON 报告；全部通过返回 true，否则 false（调用方设退出码 1）。
 */
async function runMicroBench(): Promise<boolean> {
  const failures: string[] = []
  const check = (name: string, ok: boolean, detail: string): void => {
    if (!ok) failures.push(`${name}: ${detail}`)
  }
  const results: Record<string, unknown> = {}

  // 1. tokens-buckets：~200KB 中英代码混合文本冷扫描 + 与 bucketize 缓存结果逐桶一致。
  const mixedText =
    "export function processRecordData(inputRecord: Record<string, unknown>): number {\n" +
    "  const camelCaseTotal = 123456789 + inputRecord['关键值'].length;\n" +
    "  return camelCaseTotal * 42; // コメント中文注释\n".repeat(2600)
  clearTokenCaches()
  const coldCounts = bucketize(mixedText)
  const freshCounts = emptyBuckets()
  accumulateBuckets(mixedText, freshCounts)
  check(
    "tokens-buckets.equivalence",
    JSON.stringify(coldCounts) === JSON.stringify(freshCounts),
    "accumulateBuckets 与 bucketize 冷扫描不一致",
  )
  const bucketAvgMs = timeAvgMs(30, () => {
    const target = emptyBuckets()
    accumulateBuckets(mixedText, target)
  })
  results["tokens-buckets"] = { avgMs: round(bucketAvgMs, 3), chars: mixedText.length }
  check("tokens-buckets.budget", bucketAvgMs < 50, `avg ${bucketAvgMs.toFixed(3)}ms >= 50ms`)

  // 2. line-diff：2000 行、约 5% 增删改；左右行完整性（无丢失、无重复）+ 耗时预算。
  const leftLines = Array.from({ length: 2000 }, (_, i) => `line-${i.toString()}`)
  const rightLines: string[] = []
  leftLines.forEach((line, i) => {
    if (i % 37 === 0) return
    rightLines.push(i % 53 === 0 ? `changed-${i.toString()}` : line)
    if (i % 91 === 0) rightLines.push(`inserted-${i.toString()}`)
  })
  let reconstructedOk = false
  const diffAvgMs = timeAvgMs(20, () => {
    const rows = diffLines(leftLines.join("\n"), rightLines.join("\n"))
    const leftBack = rows.flatMap((row) => (row.left === undefined ? [] : [row.left.text]))
    const rightBack = rows.flatMap((row) => (row.right === undefined ? [] : [row.right.text]))
    reconstructedOk =
      leftBack.join("\n") === leftLines.join("\n") && rightBack.join("\n") === rightLines.join("\n")
  })
  check("line-diff.reconstruction", reconstructedOk, "左右行重组与原文不一致")
  results["line-diff"] = { avgMs: round(diffAvgMs, 3), leftLines: leftLines.length }
  check("line-diff.budget", diffAvgMs < 100, `avg ${diffAvgMs.toFixed(3)}ms >= 100ms`)

  // 3. cache-chart：120 个样本、28×10 画布渲染 100 次 + 尺寸断言。
  const hitRates = Array.from({ length: 120 }, (_, i) => (i * 37) % 101)
  let chartShapeOk = false
  const chartAvgMs = timeAvgMs(100, () => {
    const rows = renderBrailleChart(hitRates, 28, 10, (pct) => (pct >= 50 ? "#0f0" : "#f00"))
    chartShapeOk = rows.length === 10 && rows.every((row) => row.length === 28)
  })
  check("cache-chart.shape", chartShapeOk, "渲染尺寸不是 10×28")
  results["cache-chart"] = { avgMs: round(chartAvgMs, 3), samples: hitRates.length }
  check("cache-chart.budget", chartAvgMs < 20, `avg ${chartAvgMs.toFixed(3)}ms >= 20ms`)

  // 4. 真实规模预算：30 轮对话全量上下文估算 5 次平均耗时（重复对象命中文本桶缓存）。
  const conv = buildConversation(30)
  const estimateAvgMs = timeAvgMs(5, () => {
    estimateContext({ system: conv.system, tools: conv.tools, messages: conv.messages })
  })
  results["estimate-context-30turns"] = { avgMs: round(estimateAvgMs, 3) }
  check("estimate-context.budget", estimateAvgMs < 300, `avg ${estimateAvgMs.toFixed(3)}ms >= 300ms`)

  // 5. Batch 10 热路径：1000 条消息长对话热缓存 collectBuckets。
  const longConv = buildConversation(500)
  collectBuckets({ system: longConv.system, tools: longConv.tools, messages: longConv.messages })
  const collectWarmAvgMs = timeAvgMs(30, () => {
    collectBuckets({ system: longConv.system, tools: longConv.tools, messages: longConv.messages })
  })
  results["tokens-collect-1000msg-warm"] = { avgMs: round(collectWarmAvgMs, 3), messages: longConv.messages.length }
  check("tokens-collect-1000msg-warm.budget", collectWarmAvgMs < 5, `avg ${collectWarmAvgMs.toFixed(3)}ms >= 5ms`)

  // 6. Batch 10 热路径：CJK 密集文本（~260KB）冷扫描。
  const cjkText = "压缩上下文索引检索与分段缓存策略校验，包含中文标点、数字12345与代码符号。".repeat(6500)
  const cjkAvgMs = timeAvgMs(20, () => {
    const target = emptyBuckets()
    accumulateBuckets(cjkText, target)
  })
  results["tokens-buckets-cjk-260kb"] = { avgMs: round(cjkAvgMs, 3), chars: cjkText.length }
  check("tokens-buckets-cjk-260kb.budget", cjkAvgMs < 20, `avg ${cjkAvgMs.toFixed(3)}ms >= 20ms`)

  // 7. Batch 10 热路径：SQLite FTS5 宽查询（2000 条消息，newest + relevance）。
  const ftsDir = mkdtempSync(join(tmpdir(), "cc-micro-fts-"))
  try {
    const db = await openTranscriptSearchDb(join(ftsDir, "transcripts.sqlite"))
    try {
      for (let b = 0; b < 50; b += 1) {
        const msgs = Array.from({ length: 40 }, (_, i) => ({
          role: i % 2 === 0 ? "user" : "assistant",
          content: [{ type: "text", text: `Block ${b} Msg ${i}: workspace compaction index search benchmark 关键检索词 ${i % 7 === 0 ? "needle_hit" : "common_term"}` }],
        }))
        db.saveBlock("s-bench", { id: `b-${b.toString()}`, fromId: `m-${(b * 40).toString()}`, toId: `m-${(b * 40 + 39).toString()}` }, msgs)
      }
      const newestHits = db.search("s-bench", "workspace", { limit: 12, sort: "newest" })
      check("sqlite-fts5-broad-newest.hits", newestHits.length === 12, `expected 12 hits, got ${newestHits.length}`)
      const ftsNewestAvgMs = timeAvgMs(20, () => {
        db.search("s-bench", "workspace", { limit: 12, sort: "newest" })
      })
      results["sqlite-fts5-broad-newest"] = { avgMs: round(ftsNewestAvgMs, 3) }
      check("sqlite-fts5-broad-newest.budget", ftsNewestAvgMs < 30, `avg ${ftsNewestAvgMs.toFixed(3)}ms >= 30ms`)

      const relHits = db.search("s-bench", "workspace", { limit: 12, sort: "relevance" })
      check("sqlite-fts5-broad-relevance.hits", relHits.length === 12, `expected 12 hits, got ${relHits.length}`)
      const ftsRelAvgMs = timeAvgMs(20, () => {
        db.search("s-bench", "workspace", { limit: 12, sort: "relevance" })
      })
      results["sqlite-fts5-broad-relevance"] = { avgMs: round(ftsRelAvgMs, 3) }
      check("sqlite-fts5-broad-relevance.budget", ftsRelAvgMs < 40, `avg ${ftsRelAvgMs.toFixed(3)}ms >= 40ms`)
    } finally {
      db.close()
    }
  } finally {
    rmSync(ftsDir, { recursive: true, force: true })
  }

  // 8. cache-drops-diff：~240KB 请求报文差异对比。
  const bigMsgs = Array.from({ length: 80 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: `Msg ${i}: ` + "The quick brown fox jumps over the lazy dog. 中文测试。".repeat(35),
  }))
  const prevReq = JSON.stringify({ model: "claude-sonnet-4", system: "sys".repeat(200), messages: bigMsgs })
  const nextReq = JSON.stringify({
    model: "claude-sonnet-4",
    system: "sys".repeat(200),
    messages: bigMsgs.map((m, i) => (i === 75 ? { ...m, content: `${m.content} MUTATED` } : m)),
  })
  const dropProbe = diffRequests(prevReq, nextReq)
  check("cache-drops-diff-240kb.cause", dropProbe.cause === "history", `expected history, got ${dropProbe.cause}`)
  const dropAvgMs = timeAvgMs(15, () => {
    diffRequests(prevReq, nextReq)
  })
  results["cache-drops-diff-240kb"] = { avgMs: round(dropAvgMs, 3), bytes: prevReq.length }
  check("cache-drops-diff-240kb.budget", dropAvgMs < 30, `avg ${dropAvgMs.toFixed(3)}ms >= 30ms`)

  const ok = failures.length === 0
  console.log(JSON.stringify({ ok, failures, micro: results }, null, 2))
  return ok
}

if (process.argv.includes("--assert")) {
  process.exitCode = (await runMicroBench()) ? 0 : 1
} else {
  await runBench()
}
