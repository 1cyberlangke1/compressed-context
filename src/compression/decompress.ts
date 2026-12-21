/**
 * 解压：把已压缩块的内容还给模型。
 *
 * - `full:false`（默认）展开一层：合并块返回直接子块的摘要；T1 块返回磁盘原文。
 * - `full:true` 递归到 T1，原文从插件自己的 transcript storage 读取。
 * - 媒体 bytes/base64 写临时文件；url/ref/缺失内容输出占位符。
 * - 返回分级：≤ INLINE_MAX 字符内联进 tool result；超出边读边写 `os.tmpdir()` 文件并回路径，
 *   模型用 read 工具打开。临时文件有 reaper（上限 TEMP_CAP，删最老），防无限堆积。
 * - copy-paste 语义：不修改任何块状态；块保持折叠，内容只是 tool result 文本。
 */

import { open, type FileHandle } from "node:fs/promises"

import { diagnostic, type Diagnostic } from "../shared/diagnostic.ts"
import { stringify } from "../shared/parts.ts"
import { countText } from "../shared/tokens.ts"
import type { Block, StorageLike } from "./state.ts"
import { loadState, sourceIdsOf } from "./state.ts"
import { renderBlock } from "./render.ts"
import {
  DEFAULT_TEMP_FILE_CAP,
  createTempFileStore,
  type TempFileStore,
  type TempFileStoreOptions,
} from "./temp-files.ts"
import { getSharedTranscriptDb } from "./transcript-db.ts"
import {
  loadTranscriptManifest,
  loadTranscriptMessage,
  type StoredMessage,
  type StoredPart,
} from "./transcript-store.ts"

/** 内联返回的默认字符上限；运行时由设置覆盖。 */
const INLINE_MAX = 10_000
/** 临时文件数量默认上限；运行时由设置覆盖。 */
const TEMP_CAP = DEFAULT_TEMP_FILE_CAP

/** decompress 的运行时限制。 */
export interface DecompressLimits {
  readonly inlineMax: number
  readonly tempCap: number
  readonly showTokens: boolean
  /** 测试可注入独立目录与时钟；生产使用默认单例。 */
  readonly tempFiles?: TempFileStore
}

/** 解压工具结果；ok 时 inline 或 path 至少一项存在。error 同时带 message（兼容旧消费方）与编译器式诊断。 */
export type DecompressResult =
  | { readonly status: "ok"; readonly inline: string; readonly path?: string; readonly tokens?: number }
  | { readonly status: "error"; readonly message: string; readonly diagnostic: Diagnostic }

/** 输入：错误码、摘要、精确字段；输出：带诊断的 error 结果。预期：message 等于诊断 summary。 */
function decompressError(
  code: string,
  summary: string,
  extra?: {
    readonly at?: string
    readonly expected?: string
    readonly got?: string
    readonly excerpt?: string
    readonly fix?: string
  },
): DecompressResult {
  return {
    status: "error",
    message: summary,
    diagnostic: diagnostic({ tool: "search_context", code, summary, ...(extra ?? {}) }),
  }
}

/** 生产默认临时文件存储；按目录前缀扫描，不维护进程内列表。 */
const defaultTempFiles = createTempFileStore({ cap: DEFAULT_TEMP_FILE_CAP })

/**
 * 输入：可选目录/保留期/时钟。
 * 输出：删除的过期文件数。
 * 预期：启动时清理上一个进程留下的 compressed-context-* 文件；只删超过保留期的。
 */
export async function cleanupStaleTempFiles(options: TempFileStoreOptions = {}): Promise<number> {
  return createTempFileStore(options).sweep()
}

/** 输入：会话；输出：删除的文件数；预期：按文件名里的会话标记跨进程删除。 */
export async function deleteSessionTempFiles(sessionID: string): Promise<number> {
  return defaultTempFiles.deleteSession(sessionID)
}

/** 输入：落盘 part + 上下文；输出：可读文本；不可还原的媒体输出占位符。 */
async function renderStoredPart(
  part: StoredPart,
  sessionID: string,
  blockID: string,
  index: number,
  tempFiles: TempFileStore,
  cap: number,
  protectedPath: string | undefined,
): Promise<string> {
  if (part.type === "text") return part.text ?? ""
  if (part.type === "tool-call") {
    return `[Tool call ${part.name ?? "?"}] ${stringify(part.input)}`
  }
  if (part.type === "tool-result") {
    return `[Tool result ${part.name ?? "?"}] ${stringify(part.result)}`
  }
  const source = part.media?.source
  const filename = part.filename === undefined ? "" : ` "${part.filename}"`
  const mime = source?.mediaType ?? "unknown"
  if (source?.type === "base64" && source.data !== undefined && source.data.length > 0) {
    const path = await tempFiles.writeMedia(sessionID, blockID, index, source.data, part.filename, cap, protectedPath)
    return `[media ${mime}${filename} saved to: ${path}]`
  }
  const kind = source?.type ?? "unknown"
  return `[unavailable media: ${mime}${filename} (${kind} not stored)]`
}

/** 输入：落盘消息 + 上下文；输出：带角色前缀的文本。 */
async function renderStoredMessage(
  message: StoredMessage,
  sessionID: string,
  blockID: string,
  messageIndex: number,
  tempFiles: TempFileStore,
  cap: number,
  protectedPath: string | undefined,
): Promise<string> {
  const lines: string[] = []
  for (const [partIndex, part] of message.content.entries()) {
    const text = await renderStoredPart(
      part,
      sessionID,
      blockID,
      messageIndex * 1000 + partIndex,
      tempFiles,
      cap,
      protectedPath,
    )
    if (text.length === 0) continue
    lines.push(message.role === "user" ? `[User]\n${text}` : text)
  }
  return lines.join("\n")
}

/**
 * 输入：storage + 会话 + 块 + 写入口。
 * 输出：无。
 * 预期：逐条读取并立即追加，缺 manifest/消息时写占位符，不把整段原文拼成字符串。
 */
async function appendStoredTranscript(
  storage: StorageLike,
  sessionID: string,
  block: Block,
  tempFiles: TempFileStore,
  cap: number,
  append: (text: string) => Promise<void>,
  getProtectedPath: () => string | undefined,
): Promise<void> {
  const renderAndAppend = async (message: StoredMessage, index: number): Promise<void> => {
    const text = await renderStoredMessage(message, sessionID, block.id, index, tempFiles, cap, getProtectedPath())
    if (text.length > 0) await append(text)
  }
  try {
    const db = await getSharedTranscriptDb()
    if (db.hasBlock(sessionID, block.id)) {
      const messages = db.loadBlockMessages(sessionID, block.id)
      for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index]
        if (message !== undefined) await renderAndAppend(message, index)
      }
      return
    }
  } catch {
    // SQLite 不可用时无缝回退旧 KV
  }
  const manifest = await loadTranscriptManifest(storage, sessionID, block.id)
  if (manifest === undefined) {
    await append(`[original transcript for ${block.id} is unavailable]`)
    return
  }
  for (let index = 0; index < manifest.count; index += 1) {
    const message = await loadTranscriptMessage(storage, sessionID, block.id, index)
    if (message === undefined) {
      await append(`[missing transcript message ${index.toString()} for ${block.id}]`)
      continue
    }
    await renderAndAppend(message, index)
  }
}

/**
 * 输入：工具参数（block 必填，full 可选）+ 会话上下文。
 * 输出：分级结果（内联文本或临时文件路径）。
 * 预期：从磁盘 transcript 按需读取；缺原文/媒体时输出占位符，不报错。
 *       超过内联上限时边读边写临时文件，避免把全文常驻内存。
 */
export async function resolveDecompress(
  args: Record<string, unknown>,
  ctx: { readonly storage: StorageLike },
  sessionID: string,
  limits: DecompressLimits = { inlineMax: INLINE_MAX, tempCap: TEMP_CAP, showTokens: true },
): Promise<DecompressResult> {
  const raw = args["block"]
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return decompressError("BLOCK_REQUIRED", "block is required (e.g. b3)", {
      at: "input.block",
      expected: "a block id string",
      got: raw === undefined ? "undefined" : JSON.stringify(raw),
      fix: "call search_context with no arguments first and pass one of its block ids, e.g. { \"block\": \"b3\" }",
    })
  }
  const blockId = raw.trim()
  // full 优先于 depth；depth 必须是正整数。
  const full = args["full"] === true
  const rawDepth = args["depth"]
  let depth: number | undefined
  if (!full && rawDepth !== undefined) {
    if (typeof rawDepth !== "number" || !Number.isInteger(rawDepth) || rawDepth < 1) {
      return decompressError("DEPTH_INVALID", "depth must be a positive integer (e.g. depth: 2)", {
        at: "input.depth",
        expected: "an integer in 1..20",
        got: `${JSON.stringify(rawDepth)} (${typeof rawDepth})`,
        fix: "pass a positive integer such as depth: 2, or omit depth to expand one level",
      })
    }
    depth = rawDepth
  }
  const tempFiles = limits.tempFiles ?? defaultTempFiles

  const state = await loadState(ctx.storage, sessionID)
  if (state.blocks.length === 0) {
    return decompressError("NO_BLOCKS", `block ${blockId} not found (session has no compressed blocks)`, {
      at: `state.blocks["${blockId}"]`,
      expected: "at least one compressed block in this session",
      got: "0 blocks",
      fix: "run compress first, then call search_context with a block id",
    })
  }

  const byId = new Map(state.blocks.map((block) => [block.id, block]))
  const target = byId.get(blockId)
  if (target === undefined) {
    return decompressError("BLOCK_NOT_FOUND", `block ${blockId} not found`, {
      at: `state.blocks["${blockId}"]`,
      expected: `an existing id, e.g. ${state.blocks[0]?.id ?? "b1"}`,
      got: `"${blockId}" not in [${state.blocks.map((b) => b.id).join(", ")}]`,
      fix: "call search_context with no arguments and copy a real block id",
    })
  }

  const WRITE_BUFFER_BYTES = 64 * 1024
  const chunks: string[] = []
  let filePath: string | undefined
  let fileHandle: FileHandle | undefined
  const writeBuf: string[] = []
  let writeBufChars = 0
  let chars = 0
  let tokens = 0
  let first = true

  const safeInlineMax =
    Number.isFinite(limits.inlineMax) && limits.inlineMax >= 0 ? Math.floor(limits.inlineMax) : INLINE_MAX
  const safeTempCap =
    Number.isFinite(limits.tempCap) && limits.tempCap >= 1 ? Math.floor(limits.tempCap) : TEMP_CAP

  const flushWriteBuf = async (): Promise<void> => {
    if (writeBuf.length === 0 || filePath === undefined) return
    fileHandle ??= await open(filePath, "a")
    await fileHandle.write(writeBuf.join(""))
    writeBuf.length = 0
    writeBufChars = 0
  }

  /** 追加一段文本；超过内联上限后转为临时文件，避免全文常驻内存。 */
  const append = async (text: string): Promise<void> => {
    if (text.length === 0) return
    const separator = first ? "" : "\n\n"
    first = false
    const payload = separator + text
    chars += payload.length
    tokens += countText(payload)
    if (filePath !== undefined) {
      writeBuf.push(payload)
      writeBufChars += payload.length
      if (writeBufChars >= WRITE_BUFFER_BYTES) {
        await flushWriteBuf()
      }
      return
    }
    chunks.push(payload)
    if (chars > safeInlineMax) {
      filePath = await tempFiles.writeText(sessionID, blockId, chunks.join(""), safeTempCap)
      chunks.length = 0
    }
  }

  // full 无限展开；depth:N 最多下探 N 层；缺省 0 层（返回直接子块的摘要）。
  // limit 语义：walk 到 level >= limit 时渲染该层子块的摘要而非继续下探。
  const MAX_DEPTH = 20
  if (!full && depth !== undefined && depth > MAX_DEPTH) {
    return decompressError("DEPTH_TOO_LARGE", `depth must be at most ${MAX_DEPTH.toString()}`, {
      at: "input.depth",
      expected: `an integer <= ${MAX_DEPTH.toString()}`,
      got: depth.toString(),
      fix: `use depth <= ${MAX_DEPTH.toString()}, or full: true to go all the way`,
    })
  }
  const limit = full ? Number.POSITIVE_INFINITY : (depth ?? 0)
  const visited = new Set<string>()
  const walk = async (block: Block, level: number): Promise<void> => {
    if (visited.has(block.id)) return
    visited.add(block.id)
    const sources = sourceIdsOf(block)
    if (sources.length === 0) {
      await appendStoredTranscript(ctx.storage, sessionID, block, tempFiles, safeTempCap, append, () => filePath)
      return
    }
    if (level >= limit) {
      // 到达深度上限：渲染直接子块的摘要，不再下探。
      for (const sourceId of sources) {
        const source = byId.get(sourceId)
        if (source !== undefined) await append(renderBlock(source))
      }
      return
    }
    for (const sourceId of sources) {
      const source = byId.get(sourceId)
      if (source === undefined) continue
      await walk(source, level + 1)
    }
  }

  try {
    await walk(target, 0)
    if (chars === 0) await append("(no restorable content for this block)")
    await flushWriteBuf()
  } finally {
    if (fileHandle !== undefined) {
      await fileHandle.close().catch(() => undefined)
    }
  }

  const tokenLabel = limits.showTokens ? ` · ≈${tokens.toString()} tok` : ""
  const depthLabel = full ? ", full" : depth === undefined ? "" : `, depth ${depth.toString()}`
  const header = `[Block ${blockId} content${depthLabel}${tokenLabel}]`

  if (filePath !== undefined) {
    return {
      status: "ok",
      inline: `${header}\nContent (${chars.toString()} chars) written to: ${filePath}\nUse the read tool to access it.`,
      path: filePath,
      tokens,
    }
  }
  return { status: "ok", inline: `${header}\n${chunks.join("")}`, tokens }
}
