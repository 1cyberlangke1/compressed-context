import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  getGroupProgressList,
  onGroupProgress,
  resetProgressRegistryForTest,
  withGroupProgress,
} from "../src/compression/progress.ts"
import {
  dotInt8,
  hammingSimilarity1Bit,
  mergeCoverageGatedHybrid,
  quantizeTo1Bit,
  shortMessageVectorDamping,
  tokenizeForSearch,
} from "../src/compression/search-tokenize.ts"
import {
  backfillDatabaseVectors,
  getSemanticRuntime,
  loadBlinkModelFromDir,
} from "../src/compression/semantic-engine.ts"
import { openSqlite } from "../src/compression/sqlite-adapter.ts"
import {
  ensureBlinkModelDownloaded,
  isBlinkModelDownloaded,
  normalizeEndpoint,
  resolveBestHfEndpoints,
  verifyModelFile,
} from "../src/compression/semantic-model-download.ts"
import { openTranscriptSearchDb } from "../src/compression/transcript-db.ts"
import { extractMessagePlainText } from "../src/compression/transcript-db-query.ts"

/** 构建一份合法的迷你 blink-64M 格式模型（config.json + tokenizer.json + model.safetensors）。 */
function buildMiniBlinkModelBytes(): {
  readonly config: Uint8Array
  readonly tokenizer: Uint8Array
  readonly safetensors: Uint8Array
} {
  const dim = 32
  // 词表：0=[PAD], 1=[UNK], 2=cache, 3=redis, 4=auth, 5=token, 6=缓存(added), 7=认证(added)
  const vocab: Record<string, number> = {
    "[PAD]": 0,
    "[UNK]": 1,
    cache: 2,
    redis: 3,
    auth: 4,
    token: 5,
    "缓": 6,
  }
  const tokenizerObj = {
    version: "1.0",
    added_tokens: [
      { id: 0, content: "[PAD]", special: true },
      { id: 1, content: "[UNK]", special: true },
      { id: 6, content: "缓存", special: false },
      { id: 7, content: "认证", special: false },
    ],
    model: {
      type: "WordPiece",
      unk_token: "[UNK]",
      continuing_subword_prefix: "##",
      max_input_chars_per_word: 100,
      vocab,
    },
  }
  const vocabSize = 8
  const weights = new Int8Array(vocabSize * dim)
  // cache / redis / 缓存 指向同一语义子空间（前 16 维为 +100）
  for (const id of [2, 3, 6]) {
    for (let d = 0; d < 16; d += 1) weights[id * dim + d] = 100
  }
  // auth / token / 认证 指向正交子空间（后 16 维为 +100）
  for (const id of [4, 5, 7]) {
    for (let d = 16; d < 32; d += 1) weights[id * dim + d] = 100
  }

  const headerJson = JSON.stringify({
    embeddings: {
      dtype: "I8",
      shape: [vocabSize, dim],
      data_offsets: [0, weights.byteLength],
    },
  })
  const headerBytes = Buffer.from(headerJson, "utf8")
  const safetensors = Buffer.alloc(8 + headerBytes.byteLength + weights.byteLength)
  safetensors.writeBigUInt64LE(BigInt(headerBytes.byteLength), 0)
  headerBytes.copy(safetensors, 8)
  Buffer.from(weights.buffer, weights.byteOffset, weights.byteLength).copy(
    safetensors,
    8 + headerBytes.byteLength,
  )

  return {
    config: Buffer.from(JSON.stringify({ max_length: 8192, normalize: true, embedding_dtype: "int8" }), "utf8"),
    tokenizer: Buffer.from(JSON.stringify(tokenizerObj), "utf8"),
    safetensors,
  }
}

describe("search-tokenize & zero-regression hybrid", () => {
  it("tokenizes CJK bigrams and splits camelCase / snake_case code identifiers", () => {
    const tokens = tokenizeForSearch("缓存失效 fetchUser_profileData")
    expect(tokens).toContain("缓")
    expect(tokens).toContain("缓存")
    expect(tokens).toContain("存失")
    expect(tokens).toContain("失效")
    expect(tokens).toContain("fetchuser_profiledata")
    expect(tokens).toContain("fetch")
    expect(tokens).toContain("user")
    expect(tokens).toContain("profile")
    expect(tokens).toContain("data")
  })

  it("quantizes vectors to 1-bit and preserves relative similarity order", () => {
    const a = new Float32Array(256).fill(0.5)
    const b = new Float32Array(256).fill(0.4)
    const c = new Float32Array(256).fill(-0.5)
    b[0] = -0.1
    const ba = quantizeTo1Bit(a)
    const bb = quantizeTo1Bit(b)
    const bc = quantizeTo1Bit(c)
    expect(hammingSimilarity1Bit(ba, bb, 0, ba.length)).toBe(255)
    expect(hammingSimilarity1Bit(ba, bc, 0, ba.length)).toBe(0)
  })

  it("computes exact int8 dot product for reranking", () => {
    const x = new Int8Array([10, -20, 30])
    const y = new Int8Array([2, -3, 4])
    expect(dotInt8(x, y)).toBe(20 + 60 + 120)
  })

  it("anchors BM25 when coverage is high and promotes vector when coverage is low", () => {
    const highCov = mergeCoverageGatedHybrid({
      bm25: [
        { id: 1, score: 12 },
        { id: 2, score: 6 },
      ],
      vector: [
        { id: 9, score: 0.9 },
        { id: 1, score: 0.4 },
      ],
      bm25TopCoverage: 0.8,
      limit: 3,
    })
    expect(highCov[0]?.id).toBe(1)

    const lowCov = mergeCoverageGatedHybrid({
      bm25: [{ id: 1, score: 2 }],
      vector: [
        { id: 9, score: 0.85 },
        { id: 2, score: 0.4 },
      ],
      bm25TopCoverage: 0.05,
      limit: 3,
    })
    expect(lowCov[0]?.id).toBe(9)
  })

  it("does not truncate long tool-call / tool-result payloads during transcript indexing", () => {
    const marker = "END_MARKER_987654321"
    const payload = `${"a".repeat(6000)} ${marker}`
    const text = extractMessagePlainText({
      role: "assistant",
      content: [
        { type: "tool-call", name: "bash", input: { cmd: payload } },
        { type: "tool-result", name: "bash", result: payload },
      ],
    })
    expect(text.length).toBeGreaterThan(12000)
    expect(text.indexOf(marker)).toBeGreaterThan(5900)
    expect(text.lastIndexOf(marker)).toBeGreaterThan(12000)
  })
})

describe("semantic model downloader (hf-mirror auto-detect, resume, fault tolerance)", () => {
  const tempDirs: string[] = []

  beforeEach(() => {
    resetProgressRegistryForTest()
  })

  afterEach(() => {
    getSemanticRuntime().unload()
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("auto-selects hf-mirror when huggingface.co fails probe", async () => {
    const fakeFetch: typeof fetch = (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (url.startsWith("https://huggingface.co")) {
        return Promise.reject(new Error("ECONNRESET"))
      }
      return Promise.resolve(new Response(null, { status: 200 }))
    }
    const endpoints = await resolveBestHfEndpoints({
      endpoints: ["https://huggingface.co", "https://hf-mirror.com"],
      fetchImpl: fakeFetch,
      probeTimeoutMs: 500,
    })
    expect(endpoints[0]).toBe("https://hf-mirror.com")
    expect(endpoints[1]).toBe("https://huggingface.co")
  })

  it("resumes partial .part download with HTTP 206, emits model group progress, and atomically finalizes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-dl-resume-"))
    tempDirs.push(dir)
    const files = buildMiniBlinkModelBytes()

    // 模拟上次被强杀后留下的半截 model.safetensors.part
    const half = Math.floor(files.safetensors.byteLength / 2)
    writeFileSync(join(dir, "model.safetensors.part"), files.safetensors.subarray(0, half))

    const seenRanges: string[] = []
    const progressEvents: { readonly group: string; readonly active: boolean; readonly ratio: number }[] = []
    const off = onGroupProgress((item) => {
      progressEvents.push({ group: item.group, active: item.active, ratio: item.ratio })
    })

    const fakeFetch: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      const reqHeaders = new Headers(init?.headers)
      const range = reqHeaders.get("range")
      const bytes = url.endsWith("config.json")
        ? files.config
        : url.endsWith("tokenizer.json")
          ? files.tokenizer
          : files.safetensors

      if (init?.method === "HEAD") {
        return Promise.resolve(new Response(null, { status: 200 }))
      }
      if (range !== null && url.endsWith("model.safetensors")) {
        seenRanges.push(range)
        const start = Number.parseInt(range.replace(/^bytes=/, "").replace(/-$/, ""), 10)
        const slice = bytes.subarray(start)
        return Promise.resolve(
          new Response(Buffer.from(slice), {
            status: 206,
            headers: {
              "content-range": `bytes ${start.toString()}-${(bytes.byteLength - 1).toString()}/${bytes.byteLength.toString()}`,
              "content-length": slice.byteLength.toString(),
            },
          }),
        )
      }
      return Promise.resolve(
        new Response(Buffer.from(bytes), {
          status: 200,
          headers: { "content-length": bytes.byteLength.toString() },
        }),
      )
    }

    const res = await ensureBlinkModelDownloaded({
      modelDir: dir,
      endpoints: ["https://hf-mirror.com"],
      fetchImpl: fakeFetch,
      skipProbe: true,
      retryDelaysMs: [10],
    })
    off()

    expect(res.ok).toBe(true)
    expect(seenRanges).toEqual([`bytes=${half.toString()}-`])
    expect(isBlinkModelDownloaded(dir)).toBe(true)
    expect(existsSync(join(dir, "model.safetensors.part"))).toBe(false)
    expect(progressEvents.some((e) => e.group === "model" && e.active)).toBe(true)
    expect(progressEvents[progressEvents.length - 1]?.active).toBe(false)
    expect(getGroupProgressList()).toHaveLength(0)
  })

  it("recovers from corrupt .part (416) and primary endpoint failures via mirror failover", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-dl-failover-"))
    tempDirs.push(dir)
    const files = buildMiniBlinkModelBytes()
    writeFileSync(join(dir, "config.json.part"), Buffer.from("CORRUPT_TOO_LONG_DATA_1234567890"))

    let saw416 = false
    let sawMirrorFallback = false

    const fakeFetch: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      const range = new Headers(init?.headers).get("range")
      if (url.endsWith("config.json") && range !== null && !saw416) {
        saw416 = true
        return Promise.resolve(new Response(null, { status: 416 }))
      }
      if (url.startsWith("https://huggingface.co") && url.endsWith("model.safetensors")) {
        return Promise.resolve(new Response("upstream 503", { status: 503 }))
      }
      if (url.startsWith("https://hf-mirror.com") && url.endsWith("model.safetensors")) {
        sawMirrorFallback = true
      }
      const bytes = url.endsWith("config.json")
        ? files.config
        : url.endsWith("tokenizer.json")
          ? files.tokenizer
          : files.safetensors
      return Promise.resolve(
        new Response(Buffer.from(bytes), { status: 200, headers: { "content-length": bytes.byteLength.toString() } }),
      )
    }

    const res = await ensureBlinkModelDownloaded({
      modelDir: dir,
      endpoints: ["https://huggingface.co", "https://hf-mirror.com"],
      fetchImpl: fakeFetch,
      skipProbe: true,
      retryDelaysMs: [5, 5, 5],
    })

    expect(res.ok).toBe(true)
    expect(saw416).toBe(true)
    expect(sawMirrorFallback).toBe(true)
    expect(verifyModelFile("model.safetensors", join(dir, "model.safetensors"))).toBe(true)
  })

  it("aborts stalled stream on primary endpoint and resumes remaining bytes from hf-mirror", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-dl-stall-"))
    tempDirs.push(dir)
    const files = buildMiniBlinkModelBytes()
    const splitAt = Math.floor(files.safetensors.byteLength / 3)
    let stalledOnce = false
    let resumedFromMirror = false

    const fakeFetch: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      const range = new Headers(init?.headers).get("range")
      const bytes = url.endsWith("config.json")
        ? files.config
        : url.endsWith("tokenizer.json")
          ? files.tokenizer
          : files.safetensors

      if (url.startsWith("https://huggingface.co") && url.endsWith("model.safetensors") && !stalledOnce) {
        stalledOnce = true
        let sent = false
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true
              controller.enqueue(bytes.subarray(0, splitAt))
              return
            }
            // 故意挂死不发后续数据，触发 stallTimeoutMs
            return new Promise<void>(() => undefined)
          },
        })
        return Promise.resolve(
          new Response(stream, {
            status: 200,
            headers: { "content-length": bytes.byteLength.toString() },
          }),
        )
      }

      if (url.startsWith("https://hf-mirror.com") && url.endsWith("model.safetensors") && range !== null) {
        resumedFromMirror = true
        const start = Number.parseInt(range.replace(/^bytes=/, "").replace(/-$/, ""), 10)
        const slice = bytes.subarray(start)
        return Promise.resolve(
          new Response(Buffer.from(slice), {
            status: 206,
            headers: {
              "content-range": `bytes ${start.toString()}-${(bytes.byteLength - 1).toString()}/${bytes.byteLength.toString()}`,
              "content-length": slice.byteLength.toString(),
            },
          }),
        )
      }

      return Promise.resolve(
        new Response(Buffer.from(bytes), {
          status: 200,
          headers: { "content-length": bytes.byteLength.toString() },
        }),
      )
    }

    const res = await ensureBlinkModelDownloaded({
      modelDir: dir,
      endpoints: ["https://huggingface.co", "https://hf-mirror.com"],
      fetchImpl: fakeFetch,
      skipProbe: true,
      stallTimeoutMs: 60,
      retryDelaysMs: [10, 10],
    })
    expect(res.ok).toBe(true)
    expect(stalledOnce).toBe(true)
    expect(resumedFromMirror).toBe(true)
    expect(isBlinkModelDownloaded(dir)).toBe(true)
  })

  it("degrades gracefully when offline or aborted without leaving corrupt final files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-dl-offline-"))
    tempDirs.push(dir)

    const offlineFetch: typeof fetch = () => Promise.reject(new Error("Network unreachable"))
    const res = await ensureBlinkModelDownloaded({
      modelDir: dir,
      endpoints: ["https://huggingface.co", "https://hf-mirror.com"],
      fetchImpl: offlineFetch,
      skipProbe: true,
      retryDelaysMs: [5],
    })

    expect(res.ok).toBe(false)
    expect(isBlinkModelDownloaded(dir)).toBe(false)
    expect(getGroupProgressList()).toHaveLength(0)

    const ac = new AbortController()
    ac.abort()
    const aborted = await ensureBlinkModelDownloaded({
      modelDir: dir,
      endpoints: ["https://hf-mirror.com"],
      fetchImpl: offlineFetch,
      signal: ac.signal,
      skipProbe: true,
    })
    expect(aborted.ok).toBe(false)
    expect(aborted.aborted).toBe(true)
  })
})

describe("semantic engine + tokenized FTS5 + hybrid search integration", () => {
  const tempDirs: string[] = []

  beforeEach(() => {
    resetProgressRegistryForTest()
  })

  afterEach(() => {
    getSemanticRuntime().unload()
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("supports 2-char CJK, camelCase code tokens, cross-lingual hybrid search, newest-first order, and instant unload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-semantic-e2e-"))
    tempDirs.push(dir)
    const files = buildMiniBlinkModelBytes()
    writeFileSync(join(dir, "config.json"), files.config)
    writeFileSync(join(dir, "tokenizer.json"), files.tokenizer)
    writeFileSync(join(dir, "model.safetensors"), files.safetensors)

    const model = loadBlinkModelFromDir(dir)
    expect(model.dim).toBe(32)
    expect(model.vocabSize).toBe(8)

    const db = await openTranscriptSearchDb(":memory:")
    try {
      db.saveBlock("s1", { id: "b1", fromId: "m1", toId: "m3" }, [
        { id: "m1", role: "user", content: [{ type: "text", text: "redis cache invalidation strategy" }] },
        { id: "m2", role: "assistant", content: [{ type: "text", text: "fetchUser_profileData handles auth token" }] },
        { id: "m3", role: "user", content: [{ type: "text", text: "老的 redis cache 策略补充" }] },
      ])

      // 1. 增强分词 FTS5：2 字中文与 camelCase/snake_case 子词直接命中
      const cjkHits = db.search("s1", "缓存")
      expect(cjkHits).toHaveLength(0)
      const codeHits = db.search("s1", "profile")
      expect(codeHits.map((h) => h.msgID)).toContain("m2")

      // 2. 后台增量向量索引构建 + 进度条上报
      const idxEvents: string[] = []
      const off = onGroupProgress((item) => {
        if (item.group === "indexing") idxEvents.push(item.badge)
      })
      const bf = await backfillDatabaseVectors(db, model)
      off()
      expect(bf.indexed).toBe(3)
      expect(bf.aborted).toBe(false)
      expect(idxEvents.length).toBeGreaterThan(0)
      expect(db.countUnindexedVectors(model.modelId)).toBe(0)

      // 3. 跨语言混合检索：中文「缓存」命中英文 "redis cache" 文档，且默认 newest 排序最新在前（m3 在 m1 前）
      const hybridNewest = db.hybridSearch("s1", "缓存", model, { sort: "newest", limit: 5 })
      expect(hybridNewest.hits.map((h) => h.msgID)).toEqual(["m3", "m1"])

      // 4. 运行时开关切换：开启后就绪，关闭后立刻卸载释放内存
      const runtime = getSemanticRuntime()
      await runtime.syncEnabled(true, () => Promise.resolve(db), { modelDir: dir, skipProbe: true })
      expect(runtime.getReadyModel()).toBeDefined()
      await runtime.syncEnabled(false, () => Promise.resolve(db))
      expect(runtime.getReadyModel()).toBeUndefined()
    } finally {
      db.close()
    }
  })
})

describe("grouped progress registry", () => {
  beforeEach(() => {
    resetProgressRegistryForTest()
  })

  it("publishes live updates during work and auto-clears on finish", async () => {
    const seen: boolean[] = []
    const off = onGroupProgress((item) => {
      seen.push(item.active)
    })
    const result = await withGroupProgress(
      { id: "model-dl", group: "model", label: "Downloading blink-64M" },
      async (report) => {
        await Promise.resolve()
        expect(getGroupProgressList()).toHaveLength(1)
        report(0.5, "50%")
        expect(getGroupProgressList()[0]?.ratio).toBe(0.5)
        return "ok"
      },
    )
    off()
    expect(result).toBe("ok")
    expect(getGroupProgressList()).toHaveLength(0)
    expect(seen[0]).toBe(true)
    expect(seen[seen.length - 1]).toBe(false)
  })
})

describe("red-team regression suite (legacy DB upgrade, security, races, edge cases)", () => {
  const tempDirs: string[] = []

  beforeEach(() => {
    resetProgressRegistryForTest()
  })

  afterEach(() => {
    getSemanticRuntime().unload()
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("upgrades a legacy DB (without search_tokens / transcript_tokens_fts) and supports backfill + DELETE without malformed error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-legacy-db-"))
    tempDirs.push(dir)
    const dbPath = join(dir, "legacy.sqlite")

    // 1. 构造老版本 schema（没有 search_tokens 列，也没有 transcript_tokens_fts）并写入历史消息
    const legacy = await openSqlite(dbPath)
    legacy.exec(`
      CREATE TABLE transcript_blocks (
        session_id TEXT NOT NULL,
        block_id TEXT NOT NULL,
        from_id TEXT NOT NULL,
        to_id TEXT NOT NULL,
        msg_count INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, block_id)
      );
      CREATE TABLE transcript_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        block_id TEXT NOT NULL,
        msg_index INTEGER NOT NULL,
        msg_id TEXT,
        role TEXT NOT NULL,
        content_json TEXT NOT NULL,
        plain_text TEXT NOT NULL,
        UNIQUE (session_id, block_id, msg_index)
      );
    `)
    legacy
      .prepare(
        `INSERT INTO transcript_blocks (session_id, block_id, from_id, to_id, msg_count, created_at)
         VALUES ('s_old', 'b1', 'm1', 'm2', 2, 1000)`,
      )
      .run()
    legacy
      .prepare(
        `INSERT INTO transcript_messages (session_id, block_id, msg_index, msg_id, role, content_json, plain_text)
         VALUES ('s_old', 'b1', 0, 'm1', 'user', '{"role":"user","content":[{"type":"text","text":"修复缓存失效"}]}', '修复缓存失效')`,
      )
      .run()
    legacy
      .prepare(
        `INSERT INTO transcript_messages (session_id, block_id, msg_index, msg_id, role, content_json, plain_text)
         VALUES ('s_old', 'b1', 1, 'm2', 'assistant', '{"role":"assistant","content":[{"type":"text","text":"fetchUser_profileData"}]}', 'fetchUser_profileData')`,
      )
      .run()
    legacy.close()

    // 2. 用新版打开：必须自动补列 + rebuild FTS5，回填与删除老行均不得抛出 malformed
    const upgraded = await openTranscriptSearchDb(dbPath)
    try {
      const filled = await upgraded.backfillSearchTokens()
      expect(filled).toBe(2)
      expect(upgraded.search("s_old", "缓存").map((h) => h.msgID)).toContain("m1")
      expect(upgraded.search("s_old", "profile").map((h) => h.msgID)).toContain("m2")
      // 删除老会话也不能触发 FTS5 malformed
      expect(() => {
        upgraded.deleteSession("s_old")
      }).not.toThrow()
      expect(upgraded.search("s_old", "缓存")).toHaveLength(0)
    } finally {
      upgraded.close()
    }
  })

  it("caps tokenizeForSearch on multi-MB base64 blobs while keeping normal code tokens intact", () => {
    const giantBase64 = "A1b2C3d4E5f6G7h8".repeat(150_000)
    const t0 = Date.now()
    const toks = tokenizeForSearch(`redis_cache ${giantBase64} endMarker`)
    const elapsed = Date.now() - t0
    expect(toks).toContain("redis")
    expect(toks).toContain("cache")
    expect(toks.length).toBeLessThanOrEqual(4096)
    expect(elapsed).toBeLessThan(1000)
  })

  it("preserves BM25 results in mergeCoverageGatedHybrid when vector is empty and coverage is 0", () => {
    const merged = mergeCoverageGatedHybrid({
      bm25: [
        { id: 10, score: 5 },
        { id: 20, score: 2 },
      ],
      vector: [],
      bm25TopCoverage: 0,
      limit: 5,
    })
    expect(merged.map((m) => m.id)).toEqual([10, 20])
  })

  it("rejects malformed safetensors/JSON files and invalid HF_ENDPOINT values", () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-malformed-"))
    tempDirs.push(dir)

    // config.json 为数组
    const badCfg = join(dir, "config.json")
    writeFileSync(badCfg, "[]")
    expect(verifyModelFile("config.json", badCfg)).toBe(false)

    // tokenizer.json vocab 为 null 或数组
    const badTok = join(dir, "tokenizer.json")
    writeFileSync(badTok, JSON.stringify({ model: { vocab: null } }))
    expect(verifyModelFile("tokenizer.json", badTok)).toBe(false)
    writeFileSync(badTok, JSON.stringify({ model: { vocab: [] } }))
    expect(verifyModelFile("tokenizer.json", badTok)).toBe(false)

    // model.safetensors 负偏移 / 浮点 shape
    const makeRawSt = (hdrObj: unknown, payloadLen: number): Buffer => {
      const hdr = Buffer.from(JSON.stringify(hdrObj), "utf8")
      const lenBuf = Buffer.alloc(8)
      lenBuf.writeBigUInt64LE(BigInt(hdr.byteLength), 0)
      return Buffer.concat([lenBuf, hdr, Buffer.alloc(payloadLen)])
    }
    const badSt = join(dir, "model.safetensors")
    writeFileSync(
      badSt,
      makeRawSt({ embeddings: { dtype: "I8", shape: [1, 32], data_offsets: [-16, 16] } }, 64),
    )
    expect(verifyModelFile("model.safetensors", badSt)).toBe(false)

    writeFileSync(
      badSt,
      makeRawSt({ embeddings: { dtype: "I8", shape: [1.5, 32], data_offsets: [0, 48] } }, 64),
    )
    expect(verifyModelFile("model.safetensors", badSt)).toBe(false)

    // HF_ENDPOINT 校验
    expect(normalizeEndpoint("https://hf-mirror.com/")).toBe("https://hf-mirror.com")
    expect(normalizeEndpoint("file:///etc/passwd")).toBeUndefined()
    expect(normalizeEndpoint("https://user:pass@evil.example")).toBeUndefined()
    expect(normalizeEndpoint("https://hf-mirror.com?q=1")).toBeUndefined()
    expect(normalizeEndpoint("not a url")).toBeUndefined()
  })

  it("recovers from mismatched HTTP 206 Content-Range by resetting .part and retrying cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-bad-206-"))
    tempDirs.push(dir)
    const files = buildMiniBlinkModelBytes()
    // 预写一段残缺 .part
    writeFileSync(join(dir, "model.safetensors.part"), files.safetensors.subarray(0, 20))

    let stAttempts = 0
    const mockFetch: typeof fetch = (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      const pick = url.endsWith("config.json")
        ? files.config
        : url.endsWith("tokenizer.json")
          ? files.tokenizer
          : files.safetensors
      if (url.endsWith("model.safetensors")) {
        stAttempts += 1
        if (stAttempts === 1) {
          // 首次故意返回错误的 Content-Range 起始偏移（0 而非 20）
          return Promise.resolve(
            new Response(Buffer.from(pick), {
              status: 206,
              headers: { "content-range": `bytes 0-${(pick.byteLength - 1).toString()}/${pick.byteLength.toString()}` },
            }),
          )
        }
      }
      return Promise.resolve(
        new Response(Buffer.from(pick), {
          status: 200,
          headers: { "content-length": pick.byteLength.toString() },
        }),
      )
    }

    const res = await ensureBlinkModelDownloaded({
      modelDir: dir,
      endpoints: ["https://mirror-a.test"],
      fetchImpl: mockFetch,
      retryDelaysMs: [1, 1],
      skipProbe: true,
    })
    expect(res.ok).toBe(true)
    expect(stAttempts).toBe(2)
    expect(isBlinkModelDownloaded(dir)).toBe(true)
  })

  it("handles rapid true -> false -> true semantic toggle without lock collision", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-rapid-toggle-"))
    tempDirs.push(dir)
    const files = buildMiniBlinkModelBytes()
    const mockFetch: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      const pick = url.endsWith("config.json")
        ? files.config
        : url.endsWith("tokenizer.json")
          ? files.tokenizer
          : files.safetensors
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve(
            new Response(Buffer.from(pick), {
              status: 200,
              headers: { "content-length": pick.byteLength.toString() },
            }),
          )
        }, 10)
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer)
            reject(new Error("aborted"))
          },
          { once: true },
        )
      })
    }

    const db = await openTranscriptSearchDb(":memory:")
    try {
      const runtime = getSemanticRuntime()
      const opts = { modelDir: dir, endpoints: ["https://fast.test"], fetchImpl: mockFetch, skipProbe: true }
      const p1 = runtime.syncEnabled(true, () => Promise.resolve(db), opts)
      await runtime.syncEnabled(false, () => Promise.resolve(db))
      const p2 = runtime.syncEnabled(true, () => Promise.resolve(db), opts)
      await Promise.allSettled([p1, p2])
      expect(runtime.getReadyModel()).toBeDefined()
      await runtime.disposeAndWait()
      expect(runtime.getReadyModel()).toBeUndefined()
    } finally {
      db.close()
    }
  })

  it("protects concurrent withGroupProgress sharing an id via owner token and monotonic seq", async () => {
    const seqs: number[] = []
    const off = onGroupProgress((item) => {
      if (item.seq !== undefined) seqs.push(item.seq)
    })

    let resolveFirst!: () => void
    let resolveSecond!: () => void
    const firstDone = new Promise<void>((r) => {
      resolveFirst = r
    })
    const secondDone = new Promise<void>((r) => {
      resolveSecond = r
    })

    const t1 = withGroupProgress({ id: "shared-id", group: "indexing", label: "Run 1" }, async () => {
      await firstDone
    })
    const t2 = withGroupProgress({ id: "shared-id", group: "indexing", label: "Run 2" }, async () => {
      await secondDone
    })

    // Run 1 先结束，但所有权已被 Run 2 接管，不能把 Run 2 的进度条清掉
    resolveFirst()
    await t1
    expect(getGroupProgressList().map((i) => i.label)).toEqual(["Run 2"])

    resolveSecond()
    await t2
    off()
    expect(getGroupProgressList()).toHaveLength(0)
    for (let i = 1; i < seqs.length; i += 1) {
      expect(seqs[i] ?? 0).toBeGreaterThan(seqs[i - 1] ?? 0)
    }
  })

  it("applies shortMessageVectorDamping so ultra-short chatter does not outrank full technical context", async () => {
    expect(shortMessageVectorDamping(0)).toBe(0.65)
    expect(shortMessageVectorDamping(3)).toBeLessThan(0.7)
    expect(shortMessageVectorDamping(16)).toBeGreaterThan(0.8)
    expect(shortMessageVectorDamping(32)).toBe(1)
    expect(shortMessageVectorDamping(500)).toBe(1)

    const dir = mkdtempSync(join(tmpdir(), "cc-damp-"))
    const bytes = buildMiniBlinkModelBytes()
    writeFileSync(join(dir, "config.json"), bytes.config)
    writeFileSync(join(dir, "tokenizer.json"), bytes.tokenizer)
    writeFileSync(join(dir, "model.safetensors"), bytes.safetensors)
    const model = loadBlinkModelFromDir(dir)

    const db = await openTranscriptSearchDb(":memory:")
    try {
      db.saveBlock(
        "ses-damp",
        { id: "b1", fromId: "m1", toId: "m2" },
        [
          { id: "m1", role: "user", content: [{ type: "text", text: "redis" }] },
          {
            id: "m2",
            role: "assistant",
            content: [
              {
                type: "text",
                text: "Detailed redis eviction policy and memory budget analysis across production shards.",
              },
            ],
          },
        ],
        model,
      )
      // 跨语言查询「缓存」无 BM25 命中，走向量精排：两条同子空间向量下，完整技术正文应排在 5 字符短消息前面
      const { hits } = db.hybridSearch("ses-damp", "缓存", model, { sort: "relevance", limit: 2 })
      expect(hits).toHaveLength(2)
      expect(hits[0]?.msgIndex).toBe(1)
      expect(hits[1]?.msgIndex).toBe(0)
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
