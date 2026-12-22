import type { Schema } from "effect"

import { isSessionDeleted } from "./deleted-sessions.ts"
import { forEachScannedEntry, type ScanStorageLike } from "../shared/scan.ts"
import type { Block, StorageLike } from "./state.ts"
import type { MessageLike } from "./select.ts"
import { getSemanticRuntime } from "./semantic-engine.ts"
import { getSharedTranscriptDb } from "./transcript-db.ts"

import { toStoredMessage, type StoredMessage, type StoredPart } from "./transcript-format.ts"
export { type StoredMessage, type StoredPart }

/** 一个 T1 块的 transcript manifest；消息本体按 msg:<index> 分开存。 */
export interface TranscriptManifest {
  readonly v: 1
  readonly sessionID: string
  readonly blockID: string
  readonly fromId: string
  readonly toId: string
  readonly count: number
  readonly createdAt: number
}

const PREFIX = "compression:transcript:"

/** 输入：sessionID；输出：该会话全部 transcript key 的公共前缀。 */
function transcriptSessionPrefix(sessionID: string): string {
  return `${PREFIX}${sessionID}:`
}

/** 输入：sessionID + blockID；输出：manifest key。 */
export function transcriptManifestKey(sessionID: string, blockID: string): string {
  return `${transcriptSessionPrefix(sessionID)}${blockID}:manifest`
}

/** 输入：sessionID + blockID + 序号；输出：单条消息 key。 */
export function transcriptMessageKey(sessionID: string, blockID: string, index: number): string {
  return `${transcriptSessionPrefix(sessionID)}${blockID}:msg:${index.toString()}`
}

/** 单批并行落盘/删除的消息上限，避免一次发散过多存储操作。 */
const BATCH_CONCURRENCY = 8

/**
 * 输入：storage + 会话 + T1 块 + 覆盖的消息。
 * 输出：无。
 * 预期：manifest 与消息批次并行启动；消息批次之间仍按固定并发上限推进；
 *       任一写入失败后置中止标记，不再启动后续批次，并等全部在途写入收尾后抛首个错误，
 *       保证返回的 Promise 拒绝时没有后台写入继续进行；删除墓碑存在时整体跳过。
 */
export async function saveTranscript(
  storage: StorageLike,
  sessionID: string,
  block: Pick<Block, "id" | "fromId" | "toId">,
  messages: readonly MessageLike[],
): Promise<void> {
  if (isSessionDeleted(sessionID)) return
  const manifest: TranscriptManifest = {
    v: 1,
    sessionID,
    blockID: block.id,
    fromId: block.fromId,
    toId: block.toId,
    count: messages.length,
    createdAt: Date.now(),
  }
  // 中止标记与首个失败（按实际发生顺序）：任一写入失败后置位，
  // 消息批次循环不再启动下一批；收尾后统一抛出首个错误，避免并发拒绝相互覆盖。
  const writeState: {
    aborted: boolean
    firstFailure: { readonly error: unknown } | undefined
  } = { aborted: false, firstFailure: undefined }
  const recordFailure = (error: unknown): void => {
    writeState.aborted = true
    writeState.firstFailure ??= { error }
  }
  const manifestWrite = (async (): Promise<void> => {
    try {
      await storage.set(transcriptManifestKey(sessionID, block.id), manifest as unknown as Schema.Json)
    } catch (error) {
      recordFailure(error)
      throw error
    }
  })()
  const messageWrites = (async (): Promise<void> => {
    try {
      for (let start = 0; start < messages.length; start += BATCH_CONCURRENCY) {
        if (writeState.aborted) return
        const slice = messages.slice(start, start + BATCH_CONCURRENCY)
        const results = await Promise.allSettled(
          slice.map((message, offset) =>
            Promise.resolve().then(() =>
              storage.set(
                transcriptMessageKey(sessionID, block.id, start + offset),
                toStoredMessage(message) as unknown as Schema.Json,
              ),
            ),
          ),
        )
        const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected")
        if (failed !== undefined) {
          recordFailure(failed.reason)
          throw failed.reason
        }
      }
    } catch (error) {
      recordFailure(error)
      throw error
    }
  })()
  // 等两条写链全部收尾才拒绝：已启动的写入不会在 Promise 结算后继续在后台运行。
  await Promise.allSettled([manifestWrite, messageWrites])
  if (writeState.firstFailure !== undefined) throw writeState.firstFailure.error
}


/**
 * 输入：storage + 会话 + T1 块 + 原文消息。
 * 输出：无。
 * 预期：优先写入独立低内存 SQLite FTS5 搜索库（不膨胀宿主 opencode.db），
 *       仅当 SQLite 不可用时降级写回旧 KV。
 */
export async function saveTranscriptToIndex(
  storage: StorageLike,
  sessionID: string,
  block: Pick<Block, "id" | "fromId" | "toId">,
  messages: readonly MessageLike[],
): Promise<void> {
  if (isSessionDeleted(sessionID)) return
  try {
    const db = await getSharedTranscriptDb()
    db.saveBlock(sessionID, block, messages, getSemanticRuntime().getReadyModel())
    return
  } catch {
    // 极端环境 SQLite 不可用时无缝降级到旧 KV
  }
  await saveTranscript(storage, sessionID, block, messages)
}

/** 输入：storage + 会话 + 块；输出：合法 manifest 或 undefined。 */
export async function loadTranscriptManifest(
  storage: StorageLike,
  sessionID: string,
  blockID: string,
): Promise<TranscriptManifest | undefined> {
  const raw = await storage.get(transcriptManifestKey(sessionID, blockID))
  if (typeof raw !== "object" || raw === null) return undefined
  const record = raw as Record<string, unknown>
  if (
    record["v"] !== 1 ||
    typeof record["sessionID"] !== "string" ||
    typeof record["blockID"] !== "string" ||
    typeof record["fromId"] !== "string" ||
    typeof record["toId"] !== "string" ||
    typeof record["count"] !== "number" ||
    !Number.isInteger(record["count"]) ||
    record["count"] < 0
  ) {
    return undefined
  }
  return {
    v: 1,
    sessionID: record["sessionID"],
    blockID: record["blockID"],
    fromId: record["fromId"],
    toId: record["toId"],
    count: record["count"],
    createdAt: typeof record["createdAt"] === "number" ? record["createdAt"] : 0,
  }
}

/** 输入：storage + 会话 + 块 + 序号；输出：落盘消息或 undefined。 */
export async function loadTranscriptMessage(
  storage: StorageLike,
  sessionID: string,
  blockID: string,
  index: number,
): Promise<StoredMessage | undefined> {
  const raw = await storage.get(transcriptMessageKey(sessionID, blockID, index))
  if (typeof raw !== "object" || raw === null) return undefined
  const record = raw as Record<string, unknown>
  if (typeof record["role"] !== "string" || !Array.isArray(record["content"])) return undefined
  return {
    ...(typeof record["id"] === "string" ? { id: record["id"] } : {}),
    role: record["role"],
    content: record["content"] as StoredPart[],
  }
}

/** 输入：storage + 会话；输出：无；预期：分批并行删掉该会话所有 manifest/message key。 */
export async function deleteTranscriptsForSession(
  storage: StorageLike & ScanStorageLike,
  sessionID: string,
): Promise<void> {
  try {
    const db = await getSharedTranscriptDb()
    db.deleteSession(sessionID)
  } catch {
    // best effort
  }
  const keys: string[] = []
  await forEachScannedEntry(storage, transcriptSessionPrefix(sessionID), (entry) => {
    keys.push(entry.key)
  })
  for (let start = 0; start < keys.length; start += BATCH_CONCURRENCY) {
    await Promise.all(keys.slice(start, start + BATCH_CONCURRENCY).map((key) => storage.remove(key)))
  }
}
