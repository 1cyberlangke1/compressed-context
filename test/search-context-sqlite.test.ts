import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { Schema } from "effect"
import { afterEach, describe, expect, it } from "vitest"

import {
  onMigrationProgress,
  resetProgressRegistryForTest,
  type MigrationProgress,
} from "../src/compression/progress.ts"
import { executeSearchContext } from "../src/compression/search-context-tool.ts"
import { saveState, type StorageLike } from "../src/compression/state.ts"
import { defaultSearchDbPath, openTranscriptSearchDb, type TranscriptSearchDb } from "../src/compression/transcript-db.ts"
import { createTempFileStore } from "../src/compression/temp-files.ts"
import { migrateLegacyTranscripts } from "../src/compression/transcript-migration.ts"
import { saveTranscript, transcriptManifestKey } from "../src/compression/transcript-store.ts"
import type { ScanStorageLike } from "../src/shared/scan.ts"

function createScanMemoryStorage(): StorageLike & ScanStorageLike & { readonly map: Map<string, Schema.Json> } {
  const map = new Map<string, Schema.Json>()
  return {
    map,
    get: (key) => Promise.resolve(map.get(key)),
    set: (key, value) => {
      map.set(key, value)
      return Promise.resolve()
    },
    remove: (key) => {
      map.delete(key)
      return Promise.resolve()
    },
    scan: ({ prefix }) => {
      const entries = [...map.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(([key, value]) => ({ key, value }))
      return Promise.resolve({ entries })
    },
  }
}

const tempDirs: string[] = []
const openDbs: TranscriptSearchDb[] = []

afterEach(() => {
  resetProgressRegistryForTest()
  while (openDbs.length > 0) {
    try {
      openDbs.pop()?.close()
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

async function createTempDb(): Promise<TranscriptSearchDb> {
  const dir = mkdtempSync(join(tmpdir(), "cc-fts-test-"))
  tempDirs.push(dir)
  const db = await openTranscriptSearchDb(join(dir, "search.sqlite"))
  openDbs.push(db)
  return db
}

describe("独立低内存 SQLite FTS5 搜索库、后台迁移与 search_context", () => {
  it("支持中英文 FTS5 trigram 模糊检索、短词 LIKE 回退、防注入与多会话严格隔离", async () => {
    const db = await createTempDb()
    db.saveBlock("ses_a", { id: "b1", fromId: "m1", toId: "m2" }, [
      { id: "m1", role: "user", content: [{ type: "text", text: "手机 Termux 环境下的 SQLite 缓存占用优化方案" }] },
      { id: "m2", role: "assistant", content: [{ type: "text", text: "建议设置 cache_size = -4000 并使用 FTS5 trigram。" }] },
    ])
    db.saveBlock("ses_b", { id: "b1", fromId: "m1", toId: "m1" }, [
      { id: "m1", role: "user", content: [{ type: "text", text: "另一个会话的秘密配置 SQLite 缓存" }] },
    ])

    // 1. 中文 3+ 字走 FTS5 trigram 命中
    const zhHits = db.search("ses_a", "缓存占用优化")
    expect(zhHits).toHaveLength(1)
    expect(zhHits[0]?.blockID).toBe("b1")
    expect(zhHits[0]?.msgIndex).toBe(0)

    // 2. 中文短词（<3 字）自动走 LIKE 回退命中
    const shortHits = db.search("ses_a", "缓存")
    expect(shortHits).toHaveLength(1)
    expect(shortHits[0]?.sessionID).toBe("ses_a")

    // 3. 英文与代码标识符命中
    const codeHits = db.search("ses_a", "cache_size")
    expect(codeHits).toHaveLength(1)
    expect(codeHits[0]?.msgIndex).toBe(1)

    // 4. 会话严格隔离：ses_a 绝搜不到 ses_b 的秘密内容
    expect(db.search("ses_a", "秘密配置")).toHaveLength(0)
    expect(db.search("ses_b", "秘密配置")).toHaveLength(1)

    // 5. 随机鹦鹉恶意/特殊符号输入绝不抛异常崩溃
    const parrotQueries = [
      "",
      "   ",
      '" OR 1=1 --',
      "***(((NOT AND NEAR)))***",
      "%_\\''\"\"",
      "🦜".repeat(50),
    ]
    for (const q of parrotQueries) {
      expect(() => db.search("ses_a", q)).not.toThrow()
    }

    // 6. 删除 ses_a 后只清理 ses_a，ses_b 完好无损
    db.deleteSession("ses_a")
    expect(db.hasBlock("ses_a", "b1")).toBe(false)
    expect(db.search("ses_a", "Termux")).toHaveLength(0)
    expect(db.hasBlock("ses_b", "b1")).toBe(true)
    expect(db.search("ses_b", "秘密配置")).toHaveLength(1)
  })

  it("多词查询含短词时逐词 AND 匹配，不再被当成整句连续短语", async () => {
    const db = await createTempDb()
    db.saveBlock("ses_mixed", { id: "b1", fromId: "m0", toId: "m2" }, [
      {
        id: "m0",
        role: "user",
        content: [{ type: "text", text: "制作封面视频时用 moss-video 渲染和 ffmpeg 处理字幕与配音" }],
      },
      { id: "m1", role: "assistant", content: [{ type: "text", text: "另一条只提到 ffmpeg 和字幕" }] },
      { id: "m2", role: "user", content: [{ type: "text", text: "完全无关的消息" }] },
    ])

    const mixedQuery = "moss-video 视频 ffmpeg 字幕 封面 渲染"
    expect(db.search("ses_mixed", mixedQuery).map((hit) => hit.msgIndex)).toEqual([0])
    expect(db.countSearch("ses_mixed", mixedQuery)).toBe(1)

    // 短词与全词都必须命中同一条消息，但词序可以打散
    expect(db.search("ses_mixed", "字幕 ffmpeg").map((hit) => hit.msgIndex).sort()).toEqual([0, 1])
    expect(db.countSearch("ses_mixed", "字幕 ffmpeg")).toBe(2)
    expect(db.search("ses_mixed", "视频 字幕").map((hit) => hit.msgIndex)).toEqual([0])
    expect(db.countSearch("ses_mixed", "视频 字幕")).toBe(1)
    expect(db.search("ses_mixed", "视频 不存在的词")).toHaveLength(0)
    expect(db.countSearch("ses_mixed", "视频 不存在的词")).toBe(0)
  })

  it("后台分批迁移：迁入 14 个正常旧 KV 块并删除旧 KV，1 个损坏块记 failed 不拖垮整体，实时推送进度", async () => {
    const storage = createScanMemoryStorage()
    const db = await createTempDb()

    for (let i = 1; i <= 14; i += 1) {
      await saveTranscript(storage, `ses_${(i % 3).toString()}`, { id: `b${i.toString()}`, fromId: "m1", toId: "m2" }, [
        { id: "m1", role: "user", content: [{ type: "text", text: `历史对话条目 #${i.toString()} 关于跨平台重构` }] },
      ])
    }
    // 故意塞入 1 个损坏的旧 manifest（随机鹦鹉破坏 KV）
    await storage.set(transcriptManifestKey("ses_corrupt", "b999"), { broken: true })

    const progressEvents: MigrationProgress[] = []
    const off = onMigrationProgress((p) => progressEvents.push(p))
    const summary = await migrateLegacyTranscripts(storage, db, { batchYield: false })
    off()

    expect(summary).toEqual({ total: 15, migrated: 14, failed: 1, skipped: false })
    // 正常旧 KV 已全部迁移进 SQLite 并从原 KV 中清理释放空间
    expect(db.search("ses_1", "跨平台重构").length).toBeGreaterThanOrEqual(4)
    expect([...storage.map.keys()].filter((k) => k.startsWith("compression:transcript:ses_1:"))).toHaveLength(0)
    // 进度事件完整推送且最终结束
    expect(progressEvents[0]?.active).toBe(true)
    expect(progressEvents[progressEvents.length - 1]?.active).toBe(false)
    expect(progressEvents[progressEvents.length - 1]?.done).toBe(true)
  })

  it("search_context 三模式：树概览、关键词检索、范围展开与超大结果落临时文件", async () => {
    const storage = createScanMemoryStorage()
    const db = await createTempDb()
    await saveState(storage, "ses_sc", {
      blocks: [
        {
          id: "b1",
          tier: 1,
          height: 1,
          summary: {
            title: "数据库架构选型",
            goal: "选型低内存 SQLite FTS5",
            constraints: [],
            decisions: [],
            progress: { completed: [], active: [], blocked: [] },
            open_items: [],
            files: [],
            facts: [],
          },
          fromId: "m0",
          toId: "m3",
          sourceTokens: 1000,
          summaryTokens: 100,
          at: 1000,
          order: 1,
        },
      ],
      attempts: 0,
    })
    db.saveBlock("ses_sc", { id: "b1", fromId: "m0", toId: "m3" }, [
      { id: "m0", role: "user", content: [{ type: "text", text: "第0条：确认 Termux 兼容性" }] },
      { id: "m1", role: "assistant", content: [{ type: "text", text: `第1条：超长日志 ${"x".repeat(4000)}` }] },
      { id: "m2", role: "user", content: [{ type: "text", text: "第2条：验证彩虹进度条" }] },
    ])
    const ctx = { storage } as unknown as Plugin.Context

    // 模式 1：无参数返回树概览
    const treeRes = await executeSearchContext({}, ctx, "ses_sc", { db })
    expect(treeRes.content).toContain("b1:T1")
    expect(treeRes.content).toContain("数据库架构选型")

    // 模式 2：关键词模糊检索
    const searchRes = await executeSearchContext({ query: "彩虹进度条" }, ctx, "ses_sc", { db })
    expect(searchRes.output.matches).toBeGreaterThanOrEqual(1)
    expect(searchRes.content).toContain("b1#2")

    // 模式 3A：范围展开（offset=0, limit=1）
    const rangeRes = await executeSearchContext({ block: "b1", full: true, offset: 0, limit: 1 }, ctx, "ses_sc", { db })
    expect(rangeRes.content).toContain("第0条：确认 Termux 兼容性")
    expect(rangeRes.content).not.toContain("第2条")

    // 模式 3B：超大结果超过 inlineMax 自动落临时文件
    const offloadRes = await executeSearchContext({ block: "b1", full: true, offset: 0, limit: 3 }, ctx, "ses_sc", {
      db,
      inlineMax: 500,
    })
    expect(offloadRes.output.path).toBeDefined()
    expect(offloadRes.content).toContain("written to:")
  })

  it("损坏/截断的 SQLite 文件自动隔离为 .corrupt-* 并重建空库，不永久崩溃", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-corrupt-test-"))
    tempDirs.push(dir)
    const dbPath = join(dir, "search-index.sqlite")
    writeFileSync(dbPath, "this is definitely not a valid sqlite database file!!!")

    const db = await openTranscriptSearchDb(dbPath)
    openDbs.push(db)
    db.saveBlock("ses_rec", { id: "b1", fromId: "m0", toId: "m0" }, [
      { id: "m0", role: "user", content: [{ type: "text", text: "自愈后成功写入" }] },
    ])
    expect(db.search("ses_rec", "自愈后成功").length).toBe(1)
    const files = readdirSync(dir)
    expect(files.some((f) => f.includes(".corrupt-"))).toBe(true)
  })

  it("多词非连续 FTS5 检索 + 语法注入 + NUL 字节 + 超长查询 + NaN/Infinity 参数安全兜底", async () => {
    const storage = createScanMemoryStorage()
    const db = await createTempDb()
    db.saveBlock("ses_fts_edge", { id: "b1", fromId: "m0", toId: "m1" }, [
      { id: "m0", role: "user", content: [{ type: "text", text: "react error happened inside router middleware" }] },
      { id: "m1", role: "assistant", content: [{ type: "text", text: "排查 foo bar 参数溢出问题" }] },
    ])
    const ctx = { storage } as unknown as Plugin.Context

    expect(db.search("ses_fts_edge", "react router").length).toBe(1)
    expect(() => db.search("ses_fts_edge", 'NOT "OR" * ^ : - NEAR/3')).not.toThrow()
    expect(() => db.search("ses_fts_edge", "foo\0bar")).not.toThrow()
    const hugeRes = await executeSearchContext({ query: "z".repeat(50_000), limit: Number.NaN }, ctx, "ses_fts_edge", { db })
    expect(hugeRes.output.matches).toBe(0)
    expect(hugeRes.content.length).toBeLessThan(200)

    const clamped = await executeSearchContext(
      { block: "b1", full: true, offset: Number.NaN, limit: Number.POSITIVE_INFINITY },
      ctx,
      "ses_fts_edge",
      { db },
    )
    expect(clamped.content).toContain("react error happened")
  })

  it("SQLite 不可用时 search_context 优雅降级到摘要搜索，不崩溃工具", async () => {
    const storage = createScanMemoryStorage()
    await saveState(storage, "ses_deg", {
      blocks: [
        {
          id: "b1",
          tier: 1,
          height: 1,
          summary: {
            title: "容灾降级测试摘要",
            goal: "验证 SQLite 抛错时仍能命中摘要",
            constraints: [],
            decisions: [],
            progress: { completed: [], active: [], blocked: [] },
            open_items: [],
            files: [],
            facts: [],
          },
          fromId: "m0",
          toId: "m1",
          sourceTokens: 500,
          summaryTokens: 50,
          at: 1000,
          order: 1,
        },
      ],
      attempts: 0,
    })
    const brokenDb = {
      driver: "bun:sqlite" as const,
      supportsFts5Trigram: true,
      saveBlock: () => { throw new Error("SQLITE_IOERR") },
      hasBlock: () => { throw new Error("SQLITE_IOERR") },
      countBlockMessages: () => 0,
      loadBlockMessages: () => [],
      search: () => { throw new Error("SQLITE_IOERR") },
      countSearch: () => {
        throw new Error("SQLITE_CORRUPT: simulated failure")
      },
      hybridSearch: () => { throw new Error("SQLITE_IOERR") },
      backfillSearchTokens: () => Promise.resolve(0),
      countUnindexedVectors: () => 0,
      listUnindexedVectors: () => [],
      upsertVectors: () => undefined,
      clearVectorCache: () => undefined,
      deleteSession: () => undefined,
      close: () => undefined,
    }
    const ctx = { storage } as unknown as Plugin.Context
    const res = await executeSearchContext({ query: "容灾降级", limit: 5 }, ctx, "ses_deg", { db: brokenDb })
    expect(res.output.matches).toBe(1)
    expect(res.content).toContain("Summary (")
    expect(res.content).toContain("容灾降级测试摘要")
  })

  it("后台迁移缺损旧 KV 拒绝截断覆盖，跨进程锁互斥且过期锁自动接管，支持 AbortSignal", async () => {
    const storage = createScanMemoryStorage()
    const db = await createTempDb()
    await storage.set("compression:transcript:ses_partial:b1:manifest", {
      version: 1,
      sessionID: "ses_partial",
      blockID: "b1",
      fromId: "m0",
      toId: "m1",
      count: 2,
      createdAt: 1000,
    })
    await storage.set("compression:transcript:ses_partial:b1:msg:0", {
      id: "m0",
      role: "user",
      content: [{ type: "text", text: "只有第0条" }],
    })

    const resPartial = await migrateLegacyTranscripts(storage, db, { batchYield: false })
    expect(resPartial.failed).toBe(1)
    expect(resPartial.migrated).toBe(0)
    expect(db.hasBlock("ses_partial", "b1")).toBe(false)
    expect(storage.map.has("compression:transcript:ses_partial:b1:manifest")).toBe(true)

    const lockDir = mkdtempSync(join(tmpdir(), "cc-lock-test-"))
    tempDirs.push(lockDir)
    const lockPath = join(lockDir, "migrate.lock")
    writeFileSync(lockPath, "")
    const skipped = await migrateLegacyTranscripts(storage, db, { batchYield: false, lockPath })
    expect(skipped.skipped).toBe(true)

    const oldTime = new Date(Date.now() - 10 * 60_000)
    utimesSync(lockPath, oldTime, oldTime)
    const recovered = await migrateLegacyTranscripts(storage, db, { batchYield: false, lockPath })
    expect(recovered.skipped).toBe(false)
    expect(existsSync(lockPath)).toBe(false)

    const ac = new AbortController()
    ac.abort()
    const aborted = await migrateLegacyTranscripts(storage, db, { batchYield: false, signal: ac.signal })
    expect(aborted.migrated).toBe(0)
    expect(aborted.failed).toBe(0)
  })

  it("Termux 边界：超长 blockID/filename 不触发 ENAMETOOLONG，缺失 HOME 自动退回 tmpdir", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-temp-name-"))
    tempDirs.push(dir)
    const store = createTempFileStore({ directory: dir })
    const txtPath = await store.writeText("ses_long", "b".repeat(300), "hello", 10)
    expect(existsSync(txtPath)).toBe(true)
    const mediaPath = await store.writeMedia("ses_long", "b".repeat(300), 0, "AA==", "f".repeat(300), 10)
    expect(existsSync(mediaPath)).toBe(true)

    const prevDb = process.env["OPENCODE_COMPRESSED_CONTEXT_DB"]
    const prevXdg = process.env["XDG_DATA_HOME"]
    const prevHome = process.env["HOME"]
    try {
      delete process.env["OPENCODE_COMPRESSED_CONTEXT_DB"]
      delete process.env["XDG_DATA_HOME"]
      process.env["HOME"] = "/"
      const resolved = defaultSearchDbPath()
      expect(resolved.startsWith("/.local")).toBe(false)
      expect(resolved).toContain("search-index.sqlite")
    } finally {
      if (prevDb !== undefined) process.env["OPENCODE_COMPRESSED_CONTEXT_DB"] = prevDb
      if (prevXdg !== undefined) process.env["XDG_DATA_HOME"] = prevXdg
      if (prevHome !== undefined) process.env["HOME"] = prevHome
    }
  })

  it("默认从新到旧排序 + 无损翻页（offset/limit/total/nextOffset + charOffset）+ 树模式不重复塞 output.inline", async () => {
    const db = await openTranscriptSearchDb(":memory:")
    openDbs.push(db)
    const storage = createScanMemoryStorage()
    const ctx = { storage } as unknown as Plugin.Context

    // 写入 b1(旧) 与 b2(新)，共 5 条都包含关键字 "部署流水线"
    db.saveBlock("ses_page", { id: "b1", fromId: "m0", toId: "m1" }, [
      { id: "m0", role: "user", content: [{ type: "text", text: "部署流水线 v1 最老方案" }] },
      { id: "m1", role: "assistant", content: [{ type: "text", text: "部署流水线 v2 次老方案" }] },
    ])
    db.saveBlock("ses_page", { id: "b2", fromId: "m2", toId: "m4" }, [
      { id: "m2", role: "user", content: [{ type: "text", text: "部署流水线 v3 中间方案" }] },
      { id: "m3", role: "assistant", content: [{ type: "text", text: "部署流水线 v4 较新方案" }] },
      { id: "m4", role: "user", content: [{ type: "text", text: "部署流水线 v5 最新定稿" }] },
    ])
    await saveState(storage, "ses_page", {
      blocks: [
        {
          id: "b1",
          tier: 1,
          height: 1,
          summary: {
            title: "旧版部署流水线",
            goal: "v1",
            constraints: [],
            decisions: [],
            progress: { completed: [], active: [], blocked: [] },
            open_items: [],
            files: [],
            facts: [],
          },
          fromId: "m0",
          toId: "m1",
          sourceTokens: 100,
          summaryTokens: 20,
          at: 1000,
          order: 1,
        },
        {
          id: "b2",
          tier: 1,
          height: 1,
          summary: {
            title: "新版部署流水线",
            goal: "v5",
            constraints: [],
            decisions: [],
            progress: { completed: [], active: [], blocked: [] },
            open_items: [],
            files: [],
            facts: [],
          },
          fromId: "m2",
          toId: "m4",
          sourceTokens: 100,
          summaryTokens: 20,
          at: 2000,
          order: 2,
        },
      ],
      attempts: 0,
    })

    // 1. 树概览不重复塞 output.inline，节省 token
    const tree = await executeSearchContext({}, ctx, "ses_page", { db })
    expect((tree.output as Record<string, unknown>)["inline"]).toBeUndefined()
    expect(tree.content).toContain("b1:T1")
    expect(tree.content).toContain("b2:T1")

    // 2. 默认从新到旧排序，并通过多轮 offset 翻页无损拿全全部 5 条
    const collected: string[] = []
    let offset = 0
    for (;;) {
      const page = await executeSearchContext({ query: "部署流水线", limit: 2, offset }, ctx, "ses_page", { db })
      expect(page.output.total).toBe(5)
      for (const line of page.content.split("\n")) {
        if (line.startsWith("- b")) collected.push(line)
      }
      if (page.output.nextOffset === undefined) break
      offset = page.output.nextOffset
    }
    expect(collected).toHaveLength(5)
    expect(collected[0]).toContain("b2#2") // 最新 v5 排第一
    expect(collected[1]).toContain("b2#1") // v4 排第二
    expect(collected[4]).toContain("b1#0") // 最老 v1 排最后

    // 3. 超长单条原文绝不硬截断：通过 charOffset 多次调用拼接可 100% 还原完整内容
    const longMarkerTail = "TAIL_MARKER_99999"
    db.saveBlock("ses_long", { id: "b1", fromId: "l0", toId: "l0" }, [
      { id: "l0", role: "user", content: [{ type: "text", text: `${"A".repeat(400)}MIDDLE${"B".repeat(400)}${longMarkerTail}` }] },
    ])
    let charOffset = 0
    let rebuilt = ""
    let hops = 0
    for (;;) {
      hops += 1
      const chunk = await executeSearchContext(
        { block: "b1", full: true, offset: 0, limit: 1, charOffset },
        ctx,
        "ses_long",
        { db, inlineMax: 300 },
      )
      // 去掉末尾的分页提示行，验证内容窗口连续拼接后完整包含首尾
      const bodyOnly = chunk.content.split("\n\n[next:")[0] ?? chunk.content
      rebuilt += bodyOnly
      if (chunk.output.nextCharOffset === undefined) break
      charOffset = chunk.output.nextCharOffset
      if (hops > 10) throw new Error("too many charOffset hops")
    }
    expect(hops).toBeGreaterThanOrEqual(3)
    expect(rebuilt).toContain("MIDDLE")
    expect(rebuilt).toContain(longMarkerTail)
  })
})
