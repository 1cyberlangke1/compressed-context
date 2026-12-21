/**
 * 静态语义向量模型（minishlab/blink-multilingual-64M-int8）跨平台下载器。
 *
 * 特性与边界防护：
 *   1. 自动检测可用镜像（严格校验 HF_ENDPOINT；否则并发探测 huggingface.co 与 hf-mirror.com 择优，失败自动故障转移）；
 *   2. 断点续传 + 原子落盘：写入 .part 临时文件，严格校验 HTTP 206 Content-Range 起始偏移与 Identity 编码后才续传，
 *      校验 safetensors/JSON 结构完整且字节数一致后才原子 rename；
 *   3. 抗强杀/断网/卡死：带所有权令牌的跨进程锁防并发写坏 .part、单 chunk / drain / arrayBuffer 均受 stall 超时保护、
 *      安全处理 WriteStream 错误杜绝未捕获 Promise 拒绝、指数退避重试、支持 AbortSignal；
 *   4. 全程接入统一分组侧边进度条（group: "model"），实时展示下载百分比、已下/总大小与镜像源。
 */

import { randomUUID } from "node:crypto"
import {
  closeSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type WriteStream,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

import { withGroupProgress } from "./progress.ts"

export const BLINK_MODEL_ID = "minishlab/blink-multilingual-64M-int8"

export const DEFAULT_HF_ENDPOINTS: readonly string[] = [
  "https://huggingface.co",
  "https://hf-mirror.com",
]

const MODEL_FILES = [
  { name: "config.json", approxBytes: 128 },
  { name: "tokenizer.json", approxBytes: 11_647_800 },
  { name: "model.safetensors", approxBytes: 64_000_088 },
] as const

export type BlinkModelFileName = (typeof MODEL_FILES)[number]["name"]

const DOWNLOAD_LOCK_NAME = ".download.lock"
const STALE_LOCK_MS = 10 * 60_000
const LOCK_PARSE_GRACE_MS = 2_000
const DEFAULT_PROBE_TIMEOUT_MS = 4_000
const DEFAULT_STALL_TIMEOUT_MS = 15_000
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [800, 2_000, 4_000]
const PROGRESS_THROTTLE_MS = 120
const CONTENT_RANGE_RE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i

export interface ModelDownloadOptions {
  readonly modelDir?: string
  readonly endpoints?: readonly string[]
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
  readonly probeTimeoutMs?: number
  readonly stallTimeoutMs?: number
  readonly retryDelaysMs?: readonly number[]
  readonly skipProbe?: boolean
}

export interface ModelDownloadResult {
  readonly ok: boolean
  readonly modelDir: string
  readonly endpoint?: string
  readonly cached?: boolean
  readonly aborted?: boolean
  readonly error?: string
}

/** 默认模型缓存目录：独立存放，全平台与 Termux 通用。 */
export function defaultSemanticModelDir(): string {
  const env = process.env["OPENCODE_COMPRESSED_CONTEXT_MODEL_DIR"]?.trim()
  if (env !== undefined && env.length > 0) return env
  const xdg = process.env["XDG_DATA_HOME"]?.trim()
  if (xdg !== undefined && xdg.length > 0) {
    return join(xdg, "opencode", "compressed-context", "models", "blink-multilingual-64M-int8")
  }
  try {
    const home = homedir().trim()
    if (home.length > 0 && home !== "/") {
      return join(home, ".local", "share", "opencode", "compressed-context", "models", "blink-multilingual-64M-int8")
    }
  } catch {
    // Termux/容器无 HOME 时退回临时目录
  }
  return join(tmpdir(), "opencode", "compressed-context", "models", "blink-multilingual-64M-int8")
}

/** 严格校验并归一化 HuggingFace 镜像地址（仅允许无凭据、无查询串的 http/https URL）。 */
export function normalizeEndpoint(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || /\s/.test(trimmed)) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined
    if (parsed.username.length > 0 || parsed.password.length > 0) return undefined
    if (parsed.search.length > 0 || parsed.hash.length > 0) return undefined
    return trimmed.replace(/\/+$/, "")
  } catch {
    return undefined
  }
}

function endpointShortName(endpoint: string): string {
  try {
    return new URL(endpoint).host
  } catch {
    return endpoint
  }
}

function fileDownloadUrl(endpoint: string, fileName: BlinkModelFileName): string {
  const norm = normalizeEndpoint(endpoint) ?? endpoint.trim().replace(/\/+$/, "")
  return `${norm}/${BLINK_MODEL_ID}/resolve/main/${fileName}`
}

function safeFileSize(filePath: string): number {
  try {
    return statSync(filePath).size
  } catch {
    return 0
  }
}

async function cancelBodyQuietly(res: Response): Promise<void> {
  try {
    await res.body?.cancel()
  } catch {
    // ignore
  }
}

/** 校验单个模型文件是否结构完整（防半截文件、恶意畸形 safetensors 或 HTML 错误页误落盘）。 */
export function verifyModelFile(fileName: BlinkModelFileName, filePath: string): boolean {
  if (!existsSync(filePath)) return false
  const size = safeFileSize(filePath)
  if (size <= 0) return false

  try {
    if (fileName === "config.json") {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    }
    if (fileName === "tokenizer.json") {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false
      const model = (parsed as { readonly model?: unknown }).model
      if (typeof model !== "object" || model === null || Array.isArray(model)) return false
      const vocab = (model as { readonly vocab?: unknown }).vocab
      return typeof vocab === "object" && vocab !== null && !Array.isArray(vocab)
    }
    // model.safetensors：只读前 8 字节 header 长度与 header JSON，不把 64MB 全部读入内存。
    if (size < 16) return false
    const fd = openSync(filePath, "r")
    try {
      const lenBuf = Buffer.alloc(8)
      if (readSync(fd, lenBuf, 0, 8, 0) < 8) return false
      const hdrLenBig = lenBuf.readBigUInt64LE(0)
      if (hdrLenBig <= 0n || hdrLenBig > 16n * 1024n * 1024n) return false
      const hdrLen = Number(hdrLenBig)
      if (8 + hdrLen > size) return false
      const hdrBuf = Buffer.alloc(hdrLen)
      if (readSync(fd, hdrBuf, 0, hdrLen, 8) < hdrLen) return false
      const hdr = JSON.parse(hdrBuf.toString("utf8")) as unknown
      if (typeof hdr !== "object" || hdr === null || Array.isArray(hdr)) return false
      const emb = (hdr as { readonly embeddings?: unknown }).embeddings
      if (typeof emb !== "object" || emb === null || Array.isArray(emb)) return false
      const embObj = emb as {
        readonly dtype?: unknown
        readonly shape?: unknown
        readonly data_offsets?: unknown
      }
      if (embObj.dtype !== "I8") return false
      if (!Array.isArray(embObj.shape) || embObj.shape.length !== 2) return false
      if (!Array.isArray(embObj.data_offsets) || embObj.data_offsets.length !== 2) return false
      const rows = embObj.shape[0] as unknown
      const dim = embObj.shape[1] as unknown
      const start = embObj.data_offsets[0] as unknown
      const end = embObj.data_offsets[1] as unknown
      if (
        typeof rows !== "number" ||
        typeof dim !== "number" ||
        typeof start !== "number" ||
        typeof end !== "number"
      ) {
        return false
      }
      if (
        !Number.isSafeInteger(rows) ||
        !Number.isSafeInteger(dim) ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end)
      ) {
        return false
      }
      if (rows <= 0 || dim <= 0 || start < 0 || end <= start) return false
      if (BigInt(rows) * BigInt(dim) !== BigInt(end - start)) return false
      return 8 + hdrLen + end <= size
    } finally {
      closeSync(fd)
    }
  } catch {
    return false
  }
}

/** 检查模型 3 个必需文件是否均已完整落盘。 */
export function isBlinkModelDownloaded(modelDir = defaultSemanticModelDir()): boolean {
  return MODEL_FILES.every((file) => verifyModelFile(file.name, join(modelDir, file.name)))
}

/** 构造候选镜像源顺序（尊重合法的 HF_ENDPOINT，其次按并发探测结果择优）。 */
export async function resolveBestHfEndpoints(options: {
  readonly endpoints?: readonly string[]
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
  readonly probeTimeoutMs?: number
  readonly skipProbe?: boolean
}): Promise<string[]> {
  const envRaw = process.env["HF_ENDPOINT"]?.trim()
  const validEnvEndpoint = envRaw !== undefined ? normalizeEndpoint(envRaw) : undefined
  const baseList = options.endpoints ?? DEFAULT_HF_ENDPOINTS
  const deduped: string[] = []
  const pushUnique = (raw: string | undefined): void => {
    if (raw === undefined) return
    const norm = normalizeEndpoint(raw)
    if (norm !== undefined && !deduped.includes(norm)) deduped.push(norm)
  }
  if (options.endpoints === undefined) pushUnique(validEnvEndpoint)
  for (const ep of baseList) pushUnique(ep)
  if (deduped.length <= 1 || options.skipProbe === true || options.signal?.aborted === true) {
    return deduped
  }
  // 用户显式指定了合法的 HF_ENDPOINT 时优先使用，其余作为备用
  if (options.endpoints === undefined && validEnvEndpoint !== undefined) {
    return deduped
  }

  const fetchFn = options.fetchImpl ?? fetch
  const timeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const probeController = new AbortController()
  const onParentAbort = (): void => {
    probeController.abort()
  }
  options.signal?.addEventListener("abort", onParentAbort, { once: true })
  const timer = setTimeout(() => {
    probeController.abort()
  }, timeoutMs)

  try {
    const winner = await Promise.any(
      deduped.map(async (ep) => {
        const res = await fetchFn(fileDownloadUrl(ep, "config.json"), {
          method: "HEAD",
          signal: probeController.signal,
          redirect: "follow",
        })
        await cancelBodyQuietly(res)
        if (!res.ok) throw new Error(`HTTP ${res.status.toString()}`)
        return ep
      }),
    )
    return [winner, ...deduped.filter((ep) => ep !== winner)]
  } catch {
    return deduped
  } finally {
    clearTimeout(timer)
    probeController.abort()
    options.signal?.removeEventListener("abort", onParentAbort)
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as { readonly code?: unknown } | null)?.code
    return code === "EPERM"
  }
}

function acquireDownloadLock(modelDir: string): (() => void) | undefined {
  mkdirSync(modelDir, { recursive: true, mode: 0o700 })
  const lockPath = join(modelDir, DOWNLOAD_LOCK_NAME)
  const token = randomUUID()
  const tryCreate = (): boolean => {
    try {
      const fd = openSync(lockPath, "wx", 0o600)
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token }))
      } finally {
        closeSync(fd)
      }
      return true
    } catch {
      return false
    }
  }
  if (!tryCreate()) {
    try {
      const raw = JSON.parse(readFileSync(lockPath, "utf8")) as {
        readonly pid?: unknown
        readonly at?: unknown
      }
      const pid = typeof raw.pid === "number" ? raw.pid : 0
      const at = typeof raw.at === "number" ? raw.at : 0
      const stale = Date.now() - at > STALE_LOCK_MS || !isPidAlive(pid)
      if (!stale) return undefined
      unlinkSync(lockPath)
    } catch {
      // 文件刚创建正在写入时给予短宽限，避免误删并发写锁者的活跃锁。
      try {
        const ageMs = Date.now() - statSync(lockPath).mtimeMs
        if (ageMs < LOCK_PARSE_GRACE_MS) return undefined
        unlinkSync(lockPath)
      } catch {
        return undefined
      }
    }
    if (!tryCreate()) return undefined
  }
  return () => {
    try {
      const raw = JSON.parse(readFileSync(lockPath, "utf8")) as { readonly token?: unknown }
      if (raw.token === token) {
        unlinkSync(lockPath)
      }
    } catch {
      // ignore
    }
  }
}

interface ParsedRangeInfo {
  readonly start?: number
  readonly end?: number
  readonly totalBytes?: number
}

function parseRangeAndTotal(res: Response, existingBytes: number): ParsedRangeInfo {
  const cr = res.headers.get("content-range")
  if (cr !== null) {
    const m = CONTENT_RANGE_RE.exec(cr.trim())
    if (m !== null) {
      const start = Number.parseInt(m[1] ?? "", 10)
      const end = Number.parseInt(m[2] ?? "", 10)
      const totalRaw = m[3] ?? "*"
      const totalBytes = totalRaw === "*" ? undefined : Number.parseInt(totalRaw, 10)
      return {
        ...(Number.isSafeInteger(start) && start >= 0 ? { start } : {}),
        ...(Number.isSafeInteger(end) && end >= 0 ? { end } : {}),
        ...(totalBytes !== undefined && Number.isSafeInteger(totalBytes) && totalBytes > 0 ? { totalBytes } : {}),
      }
    }
  }
  const cl = res.headers.get("content-length")
  if (cl !== null) {
    const parsed = Number.parseInt(cl.trim(), 10)
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return {
        totalBytes: res.status === 206 ? existingBytes + parsed : parsed,
      }
    }
  }
  return {}
}

function hasNonIdentityEncoding(res: Response): boolean {
  const enc = res.headers.get("content-encoding")?.trim().toLowerCase()
  return enc !== undefined && enc.length > 0 && enc !== "identity"
}

async function withStallAndAbort<T>(
  promise: Promise<T>,
  stallTimeoutMs: number,
  reqController: AbortController,
  signal?: AbortSignal,
  onCancel?: () => void,
): Promise<T> {
  if (signal?.aborted === true) {
    onCancel?.()
    throw new Error("Download aborted")
  }
  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    }
    const onAbort = (): void => {
      cleanup()
      reqController.abort()
      onCancel?.()
      reject(new Error("Download aborted"))
    }
    const timer = setTimeout(() => {
      cleanup()
      reqController.abort()
      onCancel?.()
      reject(new Error(`Download stalled for ${stallTimeoutMs.toString()}ms`))
    }, stallTimeoutMs)
    signal?.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (err: unknown) => {
        cleanup()
        reject(err instanceof Error ? err : new Error(String(err)))
      },
    )
  })
}

async function waitForWriterDrain(
  writer: WriteStream,
  stallTimeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted === true) throw new Error("Download aborted")
  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer)
      writer.off("drain", onDrain)
      writer.off("error", onError)
      writer.off("close", onClose)
      signal?.removeEventListener("abort", onAbort)
    }
    const onDrain = (): void => {
      cleanup()
      resolve()
    }
    const onError = (err: Error): void => {
      cleanup()
      reject(err)
    }
    const onClose = (): void => {
      cleanup()
      reject(new Error("Write stream closed unexpectedly"))
    }
    const onAbort = (): void => {
      cleanup()
      reject(new Error("Download aborted"))
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`Disk write stalled for ${stallTimeoutMs.toString()}ms`))
    }, stallTimeoutMs)

    writer.once("drain", onDrain)
    writer.once("error", onError)
    writer.once("close", onClose)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

async function closeWriterSafely(writer: WriteStream, destroy: boolean): Promise<void> {
  if (destroy) {
    writer.destroy()
    return
  }
  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      writer.off("finish", onFinish)
      writer.off("error", onError)
      writer.off("close", onClose)
    }
    const onFinish = (): void => {
      cleanup()
      resolve()
    }
    const onError = (err: Error): void => {
      cleanup()
      reject(err)
    }
    const onClose = (): void => {
      cleanup()
      resolve()
    }
    writer.once("finish", onFinish)
    writer.once("error", onError)
    writer.once("close", onClose)
    writer.end()
  })
}

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return
  if (signal?.aborted === true) throw new Error("Download aborted")
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error("Download aborted"))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function formatMb(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1)
}

async function downloadSingleFile(params: {
  readonly fileName: BlinkModelFileName
  readonly modelDir: string
  readonly endpoints: readonly string[]
  readonly fetchImpl: typeof fetch
  readonly signal?: AbortSignal
  readonly stallTimeoutMs: number
  readonly retryDelaysMs: readonly number[]
  readonly onBytes: (
    fileDownloaded: number,
    fileTotal: number | undefined,
    endpoint: string,
    deltaBytes: number,
  ) => void
}): Promise<{ readonly endpoint: string; readonly size: number }> {
  const finalPath = join(params.modelDir, params.fileName)
  const partPath = `${finalPath}.part`
  const isAborted = (): boolean => params.signal?.aborted === true
  const maxAttempts = Math.max(2, params.endpoints.length, params.retryDelaysMs.length + 1)
  let lastError: unknown

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (isAborted()) throw new Error("Download aborted")
    const endpoint = params.endpoints[attempt % params.endpoints.length]
    if (endpoint === undefined) break

    const existingBytes = existsSync(partPath) ? safeFileSize(partPath) : 0
    const reqController = new AbortController()
    const onParentAbort = (): void => {
      reqController.abort()
    }
    params.signal?.addEventListener("abort", onParentAbort, { once: true })
    const connectTimer = setTimeout(() => {
      reqController.abort()
    }, params.stallTimeoutMs)

    try {
      const headers: Record<string, string> = {
        "Accept-Encoding": "identity",
      }
      if (existingBytes > 0) headers["Range"] = `bytes=${existingBytes.toString()}-`
      const res = await params.fetchImpl(fileDownloadUrl(endpoint, params.fileName), {
        headers,
        signal: reqController.signal,
        redirect: "follow",
      })
      clearTimeout(connectTimer)

      if (res.status === 416) {
        await cancelBodyQuietly(res)
        if (verifyModelFile(params.fileName, partPath)) {
          renameSync(partPath, finalPath)
          const size = safeFileSize(finalPath)
          params.onBytes(size, size, endpoint, 0)
          return { endpoint, size }
        }
        try {
          unlinkSync(partPath)
        } catch {
          // ignore
        }
        lastError = new Error("HTTP 416 range mismatch, retrying from 0")
        continue
      }

      if (!res.ok) {
        await cancelBodyQuietly(res)
        throw new Error(`HTTP ${res.status.toString()} from ${endpointShortName(endpoint)}`)
      }

      const rangeInfo = parseRangeAndTotal(res, existingBytes)
      let append = false
      if (res.status === 206) {
        // 严格校验 Content-Range 起始字节与现有 .part 长度一致且未启用压缩编码，防止错位拼接损坏文件。
        if (existingBytes > 0 && rangeInfo.start === existingBytes && !hasNonIdentityEncoding(res)) {
          append = true
        } else {
          await cancelBodyQuietly(res)
          try {
            unlinkSync(partPath)
          } catch {
            // ignore
          }
          throw new Error("HTTP 206 Content-Range mismatch, resetting partial file")
        }
      }

      let written = append ? existingBytes : 0
      const totalBytes = rangeInfo.totalBytes
      params.onBytes(written, totalBytes, endpoint, 0)

      const writer = createWriteStream(partPath, { flags: append ? "a" : "w", mode: 0o600 })
      const writeState: { error: Error | undefined } = { error: undefined }
      writer.on("error", (err) => {
        writeState.error = err instanceof Error ? err : new Error(String(err))
      })
      const throwIfWriteError = (): void => {
        const err = writeState.error
        if (err !== undefined) throw err
      }

      let failed = false
      try {
        if (res.body === null) {
          const buf = new Uint8Array(
            await withStallAndAbort(
              res.arrayBuffer(),
              params.stallTimeoutMs,
              reqController,
              params.signal,
            ),
          )
          throwIfWriteError()
          const ok = writer.write(buf)
          if (!ok) {
            await waitForWriterDrain(writer, params.stallTimeoutMs, params.signal)
          }
          throwIfWriteError()
          written += buf.byteLength
          params.onBytes(written, totalBytes ?? written, endpoint, buf.byteLength)
        } else {
          const reader = res.body.getReader()
          try {
            for (;;) {
              throwIfWriteError()
              const chunk = await withStallAndAbort(
                reader.read(),
                params.stallTimeoutMs,
                reqController,
                params.signal,
                () => {
                  void reader.cancel().catch(() => undefined)
                },
              )
              if (chunk.done) break
              const value = chunk.value
              if (value.byteLength === 0) continue
              throwIfWriteError()
              const canContinue = writer.write(value)
              if (!canContinue) {
                await waitForWriterDrain(writer, params.stallTimeoutMs, params.signal)
              }
              throwIfWriteError()
              written += value.byteLength
              params.onBytes(written, totalBytes, endpoint, value.byteLength)
            }
          } finally {
            reader.releaseLock()
          }
        }
      } catch (err) {
        failed = true
        await cancelBodyQuietly(res)
        throw err
      } finally {
        await closeWriterSafely(writer, failed || writeState.error !== undefined)
      }

      throwIfWriteError()
      if (totalBytes !== undefined && written !== totalBytes) {
        if (written > totalBytes) {
          try {
            unlinkSync(partPath)
          } catch {
            // ignore
          }
        }
        throw new Error(`Incomplete download (${written.toString()}/${totalBytes.toString()} bytes)`)
      }
      if (!verifyModelFile(params.fileName, partPath)) {
        try {
          unlinkSync(partPath)
        } catch {
          // ignore
        }
        throw new Error(`Corrupt file checksum/header for ${params.fileName}`)
      }
      renameSync(partPath, finalPath)
      const finalSize = safeFileSize(finalPath)
      params.onBytes(finalSize, finalSize, endpoint, 0)
      return { endpoint, size: finalSize }
    } catch (error) {
      clearTimeout(connectTimer)
      lastError = error
      if (isAborted()) {
        throw new Error("Download aborted", { cause: error })
      }
      const delay = params.retryDelaysMs[attempt]
      if (attempt + 1 < maxAttempts && delay !== undefined) {
        await sleepAbortable(delay, params.signal)
      }
    } finally {
      params.signal?.removeEventListener("abort", onParentAbort)
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(typeof lastError === "string" ? lastError : "Download failed")
}

/**
 * 确保 blink-multilingual-64M-int8 已完整下载到本地；
 * 全程展示分组侧边进度条（默认开启），支持自动镜像检测、断点续传、断网/卡死重试与 Abort 中断。
 */
export async function ensureBlinkModelDownloaded(
  options: ModelDownloadOptions = {},
): Promise<ModelDownloadResult> {
  const isAborted = (): boolean => options.signal?.aborted === true
  const modelDir = options.modelDir ?? defaultSemanticModelDir()
  const verifiedFiles = new Set<BlinkModelFileName>()
  for (const f of MODEL_FILES) {
    if (verifyModelFile(f.name, join(modelDir, f.name))) {
      verifiedFiles.add(f.name)
    }
  }
  if (verifiedFiles.size === MODEL_FILES.length) {
    return { ok: true, modelDir, cached: true }
  }
  if (isAborted()) {
    return { ok: false, modelDir, aborted: true, error: "Download aborted" }
  }

  const releaseLock = acquireDownloadLock(modelDir)
  if (releaseLock === undefined) {
    return { ok: false, modelDir, error: "Another process is downloading the semantic model" }
  }

  const fetchImpl = options.fetchImpl ?? fetch
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS

  try {
    return await withGroupProgress(
      {
        id: "semantic-model-download",
        group: "model",
        label: "blink-64M-int8",
      },
      async (report) => {
        report(0, "detecting...", "blink-64M-int8")
        const endpoints = await resolveBestHfEndpoints({
          ...(options.endpoints === undefined ? {} : { endpoints: options.endpoints }),
          fetchImpl,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(options.probeTimeoutMs === undefined ? {} : { probeTimeoutMs: options.probeTimeoutMs }),
          ...(options.skipProbe === undefined ? {} : { skipProbe: options.skipProbe }),
        })
        if (endpoints.length === 0) {
          throw new Error("No valid HuggingFace endpoints available")
        }

        const perFileDownloaded = new Map<BlinkModelFileName, number>()
        const perFileTotal = new Map<BlinkModelFileName, number>()
        for (const f of MODEL_FILES) {
          const p = join(modelDir, f.name)
          if (verifiedFiles.has(f.name)) {
            const sz = safeFileSize(p)
            perFileDownloaded.set(f.name, sz)
            perFileTotal.set(f.name, sz)
          } else {
            const partPath = `${p}.part`
            const partial = existsSync(partPath) ? safeFileSize(partPath) : 0
            perFileDownloaded.set(f.name, partial)
            perFileTotal.set(f.name, Math.max(f.approxBytes, partial))
          }
        }

        const startedAt = Date.now()
        let sessionTransferredBytes = 0
        let lastEmitAt = 0
        let activeEndpoint = endpoints[0] ?? DEFAULT_HF_ENDPOINTS[0] ?? "huggingface.co"

        const emitProgress = (force: boolean): void => {
          const now = Date.now()
          if (!force && now - lastEmitAt < PROGRESS_THROTTLE_MS) return
          lastEmitAt = now
          const doneBytes = [...perFileDownloaded.values()].reduce((acc, v) => acc + v, 0)
          const totalBytes = Math.max(
            1,
            [...perFileTotal.values()].reduce((acc, v) => acc + v, 0),
          )
          const ratio = Math.min(1, doneBytes / totalBytes)
          const elapsedSec = Math.max(0.2, (now - startedAt) / 1000)
          const speedMb = sessionTransferredBytes / (1024 * 1024) / elapsedSec
          const host = endpointShortName(activeEndpoint)
          const speedText = speedMb >= 0.05 ? ` · ${speedMb.toFixed(1)} MB/s` : ""
          report(
            ratio,
            `${formatMb(doneBytes)}/${formatMb(totalBytes)} MB${speedText}`,
            `blink-64M (${host})`,
          )
        }

        emitProgress(true)

        for (const file of MODEL_FILES) {
          if (verifiedFiles.has(file.name)) continue
          const res = await downloadSingleFile({
            fileName: file.name,
            modelDir,
            endpoints,
            fetchImpl,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            stallTimeoutMs,
            retryDelaysMs,
            onBytes: (downloaded, total, ep, deltaBytes) => {
              activeEndpoint = ep
              sessionTransferredBytes += deltaBytes
              perFileDownloaded.set(file.name, downloaded)
              if (total !== undefined && total > 0) perFileTotal.set(file.name, total)
              emitProgress(false)
            },
          })
          verifiedFiles.add(file.name)
          activeEndpoint = res.endpoint
          perFileDownloaded.set(file.name, res.size)
          perFileTotal.set(file.name, res.size)
          emitProgress(true)
        }

        return { ok: true, modelDir, endpoint: activeEndpoint, cached: false }
      },
    )
  } catch (error) {
    const aborted = isAborted()
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, modelDir, ...(aborted ? { aborted: true } : {}), error: message }
  } finally {
    releaseLock()
  }
}
