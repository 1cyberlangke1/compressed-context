/**
 * 纯 TS 静态语义向量推理引擎与生命周期管理器（blink-multilingual-64M-int8）。
 *
 * 特点：
 *   - 零 ONNX / 零 WASM / 零原生 C++ 依赖，Windows / macOS / Linux / Termux ARM64 全平台通用；
 *   - 关闭 `searchSemanticEnabled` 时 0 MB 额外内存，关闭瞬间立刻中断后台任务并卸载权重与缓存；
 *   - 开启后后台自动下载（带 hf-mirror 自动检测与断点续传）→ 加载模型 → 增量补建历史向量索引，
 *     全程通过统一分组侧边进度条可见；未就绪或断网时无缝退回纯 BM25，零阻塞。
 */

import { readFileSync } from "node:fs"
import { join } from "node:path"

import { withGroupProgress } from "./progress.ts"
import { quantizeTo1Bit } from "./search-tokenize.ts"
import {
  BLINK_MODEL_ID,
  defaultSemanticModelDir,
  ensureBlinkModelDownloaded,
  type ModelDownloadOptions,
} from "./semantic-model-download.ts"
import type { TranscriptSearchDb } from "./transcript-db.ts"

export interface EncodedVector {
  readonly vec1Bit: Uint32Array
  readonly vecInt8: Int8Array
}

export interface BlinkStaticModel {
  readonly modelId: string
  readonly dim: number
  readonly vocabSize: number
  encode(text: string): EncodedVector | undefined
}

interface RawTokenizerJson {
  readonly added_tokens?: readonly {
    readonly id?: unknown
    readonly content?: unknown
    readonly special?: unknown
  }[]
  readonly model?: {
    readonly continuing_subword_prefix?: unknown
    readonly max_input_chars_per_word?: unknown
    readonly unk_token?: unknown
    readonly vocab?: Record<string, unknown>
  }
}

const UNICODE_PUNCT_RE = /\p{P}/u
const MAX_ENCODE_CHARS = 32_768

function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x20000 && cp <= 0x2a6df) ||
    (cp >= 0x2a700 && cp <= 0x2b73f) ||
    (cp >= 0x2b740 && cp <= 0x2b81f) ||
    (cp >= 0x2b820 && cp <= 0x2ceaf) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x2f800 && cp <= 0x2fa1f)
  )
}

function isPunctChar(cp: number, ch: string): boolean {
  if (
    (cp >= 33 && cp <= 47) ||
    (cp >= 58 && cp <= 64) ||
    (cp >= 91 && cp <= 96) ||
    (cp >= 123 && cp <= 126)
  ) {
    return true
  }
  return cp > 127 && UNICODE_PUNCT_RE.test(ch)
}

function isControlOrWhitespace(cp: number): "ws" | "ctrl" | "ok" {
  if (cp === 0 || cp === 0xfffd) return "ctrl"
  if (cp === 9 || cp === 10 || cp === 13 || cp === 32 || cp === 0x3000) return "ws"
  if (cp < 32 || (cp >= 0x7f && cp <= 0x9f)) return "ctrl"
  return "ok"
}

/** 轻量 BertNormalizer + BertPreTokenizer + AddedTokens + WordPiece 编码器（按码点安全切分）。 */
function buildTokenizer(raw: RawTokenizerJson): {
  readonly encodeIds: (text: string) => number[]
  readonly padId: number
  readonly unkId: number
} {
  const vocab = new Map<string, number>()
  const rawVocab: unknown = raw.model?.vocab
  if (typeof rawVocab !== "object" || rawVocab === null || Array.isArray(rawVocab)) {
    throw new Error("Invalid tokenizer.json: missing model.vocab object")
  }
  for (const [token, id] of Object.entries(rawVocab)) {
    if (typeof id === "number" && Number.isSafeInteger(id) && id >= 0) {
      vocab.set(token, id)
    }
  }

  // 非 special 的 added_tokens（blink-multilingual 含 3 万个高频中文/多语言词，如「一个」「可以」）
  const addedByFirstCp = new Map<number, { readonly text: string; readonly id: number }[]>()
  for (const entry of raw.added_tokens ?? []) {
    if (entry.special === true) continue
    if (typeof entry.content !== "string" || entry.content.length === 0) continue
    if (typeof entry.id !== "number" || !Number.isSafeInteger(entry.id) || entry.id < 0) continue
    const lower = entry.content.toLowerCase()
    vocab.set(lower, entry.id)
    const firstCp = lower.codePointAt(0)
    if (firstCp === undefined) continue
    const firstLen = firstCp > 0xffff ? 2 : 1
    if (lower.length > firstLen) {
      const bucket = addedByFirstCp.get(firstCp) ?? []
      bucket.push({ text: lower, id: entry.id })
      addedByFirstCp.set(firstCp, bucket)
    }
  }
  for (const bucket of addedByFirstCp.values()) {
    bucket.sort((a, b) => b.text.length - a.text.length)
  }

  const prefix =
    typeof raw.model?.continuing_subword_prefix === "string"
      ? raw.model.continuing_subword_prefix
      : "##"
  const maxWordChars =
    typeof raw.model?.max_input_chars_per_word === "number" && raw.model.max_input_chars_per_word > 0
      ? raw.model.max_input_chars_per_word
      : 100
  const unkToken = typeof raw.model?.unk_token === "string" ? raw.model.unk_token : "[UNK]"
  const padId = vocab.get("[PAD]") ?? 0
  const unkId = vocab.get(unkToken) ?? 1

  const encodeWordPiece = (word: string, out: number[]): void => {
    if (word.length === 0) return
    const direct = vocab.get(word)
    if (direct !== undefined) {
      out.push(direct)
      return
    }
    const cps = Array.from(word)
    if (cps.length > maxWordChars) {
      out.push(unkId)
      return
    }
    let start = 0
    const subIds: number[] = []
    while (start < cps.length) {
      let end = cps.length
      let matchedId: number | undefined
      while (start < end) {
        const sub = cps.slice(start, end).join("")
        const piece = start === 0 ? sub : `${prefix}${sub}`
        const found = vocab.get(piece)
        if (found !== undefined) {
          matchedId = found
          break
        }
        end -= 1
      }
      if (matchedId === undefined) {
        out.push(unkId)
        return
      }
      subIds.push(matchedId)
      start = end
    }
    for (const id of subIds) out.push(id)
  }

  const encodeIds = (text: string): number[] => {
    const out: number[] = []
    // 先截断再转小写，避免对数 MB 文本分配整份 lower 副本。
    const truncated = text.length > MAX_ENCODE_CHARS ? text.slice(0, MAX_ENCODE_CHARS) : text
    const lower = truncated.toLowerCase()
    const len = lower.length
    let buf = ""

    const flushBuf = (): void => {
      if (buf.length === 0) return
      encodeWordPiece(buf, out)
      buf = ""
    }

    let i = 0
    while (i < len && out.length < 8192) {
      const cp = lower.codePointAt(i)
      if (cp === undefined) break
      const step = cp > 0xffff ? 2 : 1
      const ch = lower.slice(i, i + step)
      const kind = isControlOrWhitespace(cp)
      if (kind !== "ok") {
        flushBuf()
        i += step
        continue
      }

      // 优先尝试多字 added_token（如中文词「缓存」「系统」；若为纯 ASCII 词须满足词边界防截断英文整词）
      if (buf.length === 0 || isCjkCodePoint(cp)) {
        const bucket = addedByFirstCp.get(cp)
        if (bucket !== undefined) {
          let hit: { readonly text: string; readonly id: number } | undefined
          for (const candidate of bucket) {
            if (!lower.startsWith(candidate.text, i)) continue
            const lastCp = candidate.text.codePointAt(candidate.text.length - 1) ?? 0
            const nextCp =
              i + candidate.text.length < len ? (lower.codePointAt(i + candidate.text.length) ?? 0) : 0
            const isAsciiAlnum = (c: number): boolean =>
              (c >= 48 && c <= 57) || (c >= 97 && c <= 122) || c === 95
            if (isAsciiAlnum(lastCp) && isAsciiAlnum(nextCp)) continue
            hit = candidate
            break
          }
          if (hit !== undefined) {
            flushBuf()
            out.push(hit.id)
            i += hit.text.length
            continue
          }
        }
      }

      if (isCjkCodePoint(cp)) {
        flushBuf()
        const id = vocab.get(ch)
        if (id !== undefined) out.push(id)
        i += step
        continue
      }

      if (isPunctChar(cp, ch)) {
        flushBuf()
        const id = vocab.get(ch)
        if (id !== undefined) out.push(id)
        i += step
        continue
      }

      buf += ch
      i += step
    }
    flushBuf()
    return out
  }

  return { encodeIds, padId, unkId }
}

/** 从本地目录加载 blink-multilingual-64M-int8 静态向量模型（纯 TS，零原生依赖）。 */
export function loadBlinkModelFromDir(modelDir = defaultSemanticModelDir()): BlinkStaticModel {
  const tokenizerRaw = JSON.parse(readFileSync(join(modelDir, "tokenizer.json"), "utf8")) as RawTokenizerJson
  const { encodeIds, padId, unkId } = buildTokenizer(tokenizerRaw)

  const rawBuf = readFileSync(join(modelDir, "model.safetensors"))
  if (rawBuf.byteLength < 16) {
    throw new Error("Invalid safetensors file: too small")
  }
  const hdrLenBig = rawBuf.readBigUInt64LE(0)
  if (hdrLenBig <= 0n || hdrLenBig > 16n * 1024n * 1024n) {
    throw new Error("Invalid safetensors header length")
  }
  const hdrLen = Number(hdrLenBig)
  if (8 + hdrLen > rawBuf.byteLength) {
    throw new Error("Invalid safetensors header length")
  }
  const hdr = JSON.parse(rawBuf.subarray(8, 8 + hdrLen).toString("utf8")) as unknown
  if (typeof hdr !== "object" || hdr === null || Array.isArray(hdr)) {
    throw new Error("Invalid safetensors header JSON")
  }
  const emb = (hdr as { readonly embeddings?: unknown }).embeddings
  if (typeof emb !== "object" || emb === null || Array.isArray(emb)) {
    throw new Error("Invalid safetensors embeddings metadata")
  }
  const embObj = emb as {
    readonly dtype?: unknown
    readonly shape?: unknown
    readonly data_offsets?: unknown
  }
  if (
    embObj.dtype !== "I8" ||
    !Array.isArray(embObj.shape) ||
    embObj.shape.length !== 2 ||
    !Array.isArray(embObj.data_offsets) ||
    embObj.data_offsets.length !== 2
  ) {
    throw new Error("Invalid safetensors embeddings metadata")
  }
  const vocabSize = embObj.shape[0] as unknown
  const dim = embObj.shape[1] as unknown
  const dataStart = embObj.data_offsets[0] as unknown
  const dataEnd = embObj.data_offsets[1] as unknown
  if (
    typeof vocabSize !== "number" ||
    typeof dim !== "number" ||
    typeof dataStart !== "number" ||
    typeof dataEnd !== "number" ||
    !Number.isSafeInteger(vocabSize) ||
    !Number.isSafeInteger(dim) ||
    !Number.isSafeInteger(dataStart) ||
    !Number.isSafeInteger(dataEnd) ||
    vocabSize <= 0 ||
    dim <= 0 ||
    dataStart < 0 ||
    dataEnd <= dataStart
  ) {
    throw new Error("Invalid safetensors embeddings bounds")
  }
  const byteLength = dataEnd - dataStart
  if (
    BigInt(vocabSize) * BigInt(dim) !== BigInt(byteLength) ||
    8 + hdrLen + dataEnd > rawBuf.byteLength
  ) {
    throw new Error("Invalid safetensors embeddings byte range")
  }
  const byteOffset = rawBuf.byteOffset + 8 + hdrLen + dataStart
  const weights = new Int8Array(rawBuf.buffer, byteOffset, byteLength)

  return {
    modelId: BLINK_MODEL_ID,
    dim,
    vocabSize,
    encode(text: string): EncodedVector | undefined {
      const ids = encodeIds(text)
      if (ids.length === 0) return undefined
      const acc = new Float32Array(dim)
      let count = 0
      for (const id of ids) {
        if (id === padId || id === unkId || id < 0 || id >= vocabSize) continue
        const base = id * dim
        for (let d = 0; d < dim; d += 1) {
          acc[d] = (acc[d] ?? 0) + (weights[base + d] ?? 0)
        }
        count += 1
      }
      if (count === 0) return undefined
      let normSq = 0
      for (let d = 0; d < dim; d += 1) {
        const v = (acc[d] ?? 0) / count
        acc[d] = v
        normSq += v * v
      }
      const norm = Math.sqrt(normSq)
      if (!Number.isFinite(norm) || norm <= 1e-9) return undefined
      const vecInt8 = new Int8Array(dim)
      for (let d = 0; d < dim; d += 1) {
        const scaled = Math.round(((acc[d] ?? 0) / norm) * 127)
        vecInt8[d] = Math.max(-127, Math.min(127, scaled))
      }
      return {
        vecInt8,
        vec1Bit: quantizeTo1Bit(vecInt8),
      }
    },
  }
}

const BACKFILL_BATCH_SIZE = 64

/** 后台增量补建 SQLite 历史消息向量索引（支持强杀后续建与 Abort 中断）。 */
export async function backfillDatabaseVectors(
  db: TranscriptSearchDb,
  model: BlinkStaticModel,
  signal?: AbortSignal,
): Promise<{ readonly indexed: number; readonly aborted: boolean }> {
  const initialRemaining = db.countUnindexedVectors(model.modelId)
  if (initialRemaining <= 0) return { indexed: 0, aborted: false }

  const isAborted = (): boolean => signal?.aborted === true
  let indexed = 0
  await withGroupProgress(
    {
      id: "semantic-vector-indexing",
      group: "indexing",
      label: "Vector index",
    },
    async (report) => {
      report(0, `0/${initialRemaining.toString()}`)
      for (;;) {
        if (isAborted()) break
        const rows = db.listUnindexedVectors(model.modelId, BACKFILL_BATCH_SIZE)
        if (rows.length === 0) break
        const batch: {
          readonly msgId: number
          readonly sessionID: string
          readonly modelId: string
          readonly vec1Bit: Uint8Array
          readonly vecInt8: Uint8Array
        }[] = []
        for (const row of rows) {
          if (isAborted()) break
          const encoded = model.encode(row.plainText)
          const vecInt8 = encoded?.vecInt8 ?? new Int8Array(model.dim)
          const vec1Bit = encoded?.vec1Bit ?? new Uint32Array(Math.ceil(model.dim / 32))
          batch.push({
            msgId: row.id,
            sessionID: row.sessionID,
            modelId: model.modelId,
            vec1Bit: new Uint8Array(vec1Bit.buffer, vec1Bit.byteOffset, vec1Bit.byteLength),
            vecInt8: new Uint8Array(vecInt8.buffer, vecInt8.byteOffset, vecInt8.byteLength),
          })
        }
        if (batch.length > 0) {
          db.upsertVectors(batch)
          indexed += batch.length
          const total = Math.max(initialRemaining, indexed)
          report(Math.min(1, indexed / total), `${indexed.toString()}/${total.toString()}`)
        }
        await new Promise<void>((resolve) => {
          setImmediate(resolve)
        })
      }
    },
  )

  return { indexed, aborted: isAborted() }
}

/** 进程级语义向量引擎管理器：支持按需启用、即时卸载释内存与后台索引（串行化代次防快速切换竞态）。 */
class SemanticSearchRuntime {
  private enabled = false
  private model: BlinkStaticModel | undefined
  private abortController: AbortController | undefined
  private activeTask: Promise<void> | undefined
  private lastTask: Promise<void> = Promise.resolve()
  private boundDb: TranscriptSearchDb | undefined
  private generation = 0

  isEnabled(): boolean {
    return this.enabled
  }

  getReadyModel(): BlinkStaticModel | undefined {
    return this.enabled ? this.model : undefined
  }

  /** 切换开关：关闭时立刻中止下载/建索引并释放全部内存；开启时等待前一代完全释放锁后再下载→加载→增量建索引。 */
  syncEnabled(
    enabled: boolean,
    getDb: () => Promise<TranscriptSearchDb>,
    downloadOptions: ModelDownloadOptions = {},
  ): Promise<void> {
    if (!enabled) {
      this.unload()
      return Promise.resolve()
    }
    if (this.enabled && (this.model !== undefined || this.activeTask !== undefined)) {
      return this.activeTask ?? Promise.resolve()
    }

    const gen = ++this.generation
    this.enabled = true
    this.abortController?.abort()
    const controller = new AbortController()
    this.abortController = controller
    const prevTask = this.lastTask

    const isStillActive = (): boolean =>
      !controller.signal.aborted && this.enabled && this.generation === gen

    const task = (async () => {
      try {
        // 等待前一代后台任务完成清理并释放 .download.lock，避免快速 true->false->true 撞锁。
        await prevTask.catch(() => undefined)
        if (!isStillActive()) return

        const dl = await ensureBlinkModelDownloaded({
          ...downloadOptions,
          signal: controller.signal,
        })
        if (!dl.ok || !isStillActive()) return

        const loaded = await withGroupProgress(
          {
            id: "semantic-model-load",
            group: "model",
            label: "Loading blink-64M",
          },
          () => Promise.resolve(loadBlinkModelFromDir(dl.modelDir)),
        )
        if (!isStillActive()) return
        this.model = loaded

        const db = await getDb()
        if (!isStillActive()) return
        this.boundDb = db
        await backfillDatabaseVectors(db, loaded, controller.signal)
      } catch {
        // 断网或模型加载异常时静默降级为纯 BM25，绝不阻塞主流程
      } finally {
        if (this.abortController === controller && this.generation === gen) {
          this.activeTask = undefined
        }
      }
    })()

    this.activeTask = task
    this.lastTask = task.catch(() => undefined)
    return task
  }

  /** 立刻中止一切后台任务并释放模型权重，恢复 0 MB 额外内存。 */
  unload(): void {
    this.generation += 1
    this.enabled = false
    this.abortController?.abort()
    this.abortController = undefined
    this.activeTask = undefined
    this.model = undefined
    this.boundDb?.clearVectorCache()
    this.boundDb = undefined
  }

  /** 卸载并等待当前后台任务彻底退出，确保关闭数据库前不再有并发写入。 */
  async disposeAndWait(): Promise<void> {
    this.unload()
    await this.lastTask.catch(() => undefined)
  }

  /** 仅供测试注入内存模型，跳过磁盘下载。 */
  setModelForTest(model: BlinkStaticModel | undefined): void {
    this.unload()
    if (model !== undefined) {
      this.enabled = true
      this.model = model
    }
  }
}

const RUNTIME_KEY = Symbol.for("compressed-context.semantic-runtime.v1")

export function getSemanticRuntime(): SemanticSearchRuntime {
  const host = globalThis as Record<PropertyKey, unknown>
  const existing = host[RUNTIME_KEY]
  if (existing instanceof SemanticSearchRuntime) return existing
  const created = new SemanticSearchRuntime()
  host[RUNTIME_KEY] = created
  return created
}
