/**
 * 旧 KV (`compression:transcript:*`) → 独立 SQLite FTS5 搜索库的后台分批迁移器。
 *
 * 输入：OpenCode 插件存储 `storage` + 目标 `TranscriptSearchDb`。
 * 输出：非阻塞后台迁移任务，逐块把旧 KV 迁入独立搜索库并清理旧 KV 释放 `opencode.db` 空间。
 * 预期：
 *   - 进程级防重入，不会重复启动多次迁移；
 *   - 每迁完一批主动让出事件循环，不卡顿会话响应；
 *   - 全程通过 `publishMigrationProgress` 上报实时进度，供 TUI 弹窗告知并展示侧栏进度条；
 *   - 单块损坏/缺失时记录 failed 计数并继续迁移其余块，绝不崩溃或半途损坏数据。
 */

import { closeSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs"
import { dirname } from "node:path"

import { forEachScannedEntry, type ScanStorageLike } from "../shared/scan.ts"
import { isSessionDeleted } from "./deleted-sessions.ts"
import { publishMigrationProgress } from "./progress.ts"
import type { StorageLike } from "./state.ts"
import type { TranscriptSearchDb } from "./transcript-db.ts"
import {
  loadTranscriptManifest,
  transcriptMessageKey,
  type StoredMessage,
  type TranscriptManifest,
} from "./transcript-store.ts"

const TRANSCRIPT_PREFIX = "compression:transcript:"
const MANIFEST_SUFFIX = ":manifest"

/** 一次后台迁移的结果摘要。 */
export interface MigrationSummary {
  readonly total: number
  readonly migrated: number
  readonly failed: number
  readonly skipped: boolean
}

let activeMigration: Promise<MigrationSummary> | undefined
const LOCK_STALE_MS = 5 * 60_000

function acquireCrossProcessLock(lockPath: string | undefined): (() => void) | undefined {
  if (lockPath === undefined || lockPath.length === 0) return () => undefined
  try {
    mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 })
  } catch {
    return () => undefined
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, "wx", 0o600)
      closeSync(fd)
      return () => {
        try {
          unlinkSync(lockPath)
        } catch {
          // ignore
        }
      }
    } catch (error) {
      const code = (error as { code?: unknown }).code
      if (code !== "EEXIST") return () => undefined
      try {
        const st = statSync(lockPath)
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath)
          continue
        }
      } catch {
        continue
      }
      return undefined
    }
  }
  return undefined
}

/** 输入：manifest key；输出：拆出的 sessionID 与 blockID；格式不合法时 undefined。 */
function parseManifestKey(key: string): { readonly sessionID: string; readonly blockID: string } | undefined {
  if (!key.startsWith(TRANSCRIPT_PREFIX) || !key.endsWith(MANIFEST_SUFFIX)) return undefined
  const body = key.slice(TRANSCRIPT_PREFIX.length, -MANIFEST_SUFFIX.length)
  const sep = body.lastIndexOf(":")
  if (sep <= 0 || sep >= body.length - 1) return undefined
  const sessionID = body.slice(0, sep)
  const blockID = body.slice(sep + 1)
  return { sessionID, blockID }
}

/** 让出一次事件循环，避免大批量迁移长时间占用主线程。 */
function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/** 读取单条旧 KV 消息；损坏时返回占位符不阻断迁移。 */
async function readLegacyMessage(
  storage: StorageLike,
  sessionID: string,
  blockID: string,
  index: number,
): Promise<StoredMessage | undefined> {
  const raw = await storage.get(transcriptMessageKey(sessionID, blockID, index))
  if (typeof raw !== "object" || raw === null) return undefined
  const record = raw as { readonly id?: unknown; readonly role?: unknown; readonly content?: unknown }
  if (typeof record.role !== "string" || !Array.isArray(record.content)) return undefined
  return raw as unknown as StoredMessage
}

/** 删除已成功迁移到 SQLite 的旧 KV 条目，释放宿主 opencode.db 体积。 */
async function removeLegacyBlockKv(
  storage: StorageLike,
  manifestKey: string,
  manifest: TranscriptManifest,
): Promise<void> {
  for (let index = 0; index < manifest.count; index += 1) {
    try {
      await storage.remove(transcriptMessageKey(manifest.sessionID, manifest.blockID, index))
    } catch {
      // best effort
    }
  }
  try {
    await storage.remove(manifestKey)
  } catch {
    // best effort
  }
}

/**
 * 输入：storage + 目标 SQLite 搜索库 + 可选进度回调。
 * 输出：迁移结果摘要。
 * 预期：先扫描全部待迁移的旧 manifest 键；若为 0 条直接返回 skipped=true（不弹窗、不显示进度条）；
 *       若 >= 1 条则实时推送进度、逐块迁移并删除旧 KV，结束时广播 done=true。
 */
export async function migrateLegacyTranscripts(
  storage: StorageLike,
  db: TranscriptSearchDb,
  options?: {
    readonly batchYield?: boolean
    readonly signal?: AbortSignal
    readonly lockPath?: string
    readonly onProgress?: (progress: { readonly total: number; readonly migrated: number; readonly failed: number }) => void
  },
): Promise<MigrationSummary> {
  const scanStorage = storage as ScanStorageLike
  if (scanStorage.scan === undefined) {
    return { total: 0, migrated: 0, failed: 0, skipped: true }
  }
  const releaseLock = acquireCrossProcessLock(options?.lockPath)
  if (releaseLock === undefined) {
    return { total: 0, migrated: 0, failed: 0, skipped: true }
  }

  const targets: { readonly key: string; readonly sessionID: string; readonly blockID: string }[] = []
  await forEachScannedEntry(scanStorage, TRANSCRIPT_PREFIX, (entry) => {
    const parsed = parseManifestKey(entry.key)
    if (parsed !== undefined) {
      targets.push({ key: entry.key, sessionID: parsed.sessionID, blockID: parsed.blockID })
    }
  })

  if (targets.length === 0) {
    releaseLock()
    return { total: 0, migrated: 0, failed: 0, skipped: true }
  }

  const startedAt = Date.now()
  let migrated = 0
  let failed = 0
  const total = targets.length

  const report = (active: boolean, done: boolean): void => {
    publishMigrationProgress({
      active,
      total,
      migrated,
      failed,
      startedAt,
      updatedAt: Date.now(),
      done,
    })
    options?.onProgress?.({ total, migrated, failed })
  }

  report(true, false)

  try {
    for (const item of targets) {
      if (options?.signal?.aborted) break
      try {
        const manifest = await loadTranscriptManifest(storage, item.sessionID, item.blockID)
        if (manifest === undefined) {
          failed += 1
          report(true, false)
          continue
        }
        // 若另一进程或本次会话已经把完整块写入 SQLite，直接清理残留旧 KV，绝不拿残缺数据覆盖。
        if (db.hasBlock(manifest.sessionID, manifest.blockID) && db.countBlockMessages(manifest.sessionID, manifest.blockID) >= manifest.count) {
          await removeLegacyBlockKv(storage, item.key, manifest)
          migrated += 1
          report(true, false)
          continue
        }
        const messages: StoredMessage[] = []
        for (let index = 0; index < manifest.count; index += 1) {
          const msg = await readLegacyMessage(storage, manifest.sessionID, manifest.blockID, index)
          if (msg !== undefined) messages.push(msg)
        }
        // 防数据截断：读取出的消息数少于 manifest.count 说明旧 KV 已缺损或正在被另一进程删除，
        // 绝不写入半截块覆盖 SQLite，也绝不删除剩余旧 KV。
        if (messages.length < manifest.count) {
          failed += 1
          report(true, false)
          continue
        }
        // 防复活已删会话：写入前再次核对墓碑与旧 manifest 仍在场。
        if (isSessionDeleted(manifest.sessionID)) {
          await removeLegacyBlockKv(storage, item.key, manifest)
          migrated += 1
          report(true, false)
          continue
        }
        const stillPresent = await loadTranscriptManifest(storage, item.sessionID, item.blockID)
        if (stillPresent === undefined) {
          continue
        }
        db.saveBlock(
          manifest.sessionID,
          { id: manifest.blockID, fromId: manifest.fromId, toId: manifest.toId },
          messages,
        )
        await removeLegacyBlockKv(storage, item.key, manifest)
        migrated += 1
      } catch {
        failed += 1
      }
      report(true, false)
      if (options?.batchYield !== false) {
        await yieldEventLoop()
      }
    }
  } finally {
    releaseLock()
    report(false, true)
  }

  return { total, migrated, failed, skipped: false }
}

/**
 * 进程级防重入后台迁移入口。
 * 预期：多次调用共享同一个在途迁移 Promise，不重复扫描和写盘。
 */
export function scheduleLegacyTranscriptMigration(
  storage: StorageLike,
  getDb: () => Promise<TranscriptSearchDb>,
  options?: { readonly signal?: AbortSignal; readonly lockPath?: string },
): Promise<MigrationSummary> {
  if (activeMigration !== undefined) return activeMigration
  const run = (async (): Promise<MigrationSummary> => {
    try {
      const db = await getDb()
      if (options?.signal?.aborted) {
        return { total: 0, migrated: 0, failed: 0, skipped: true }
      }
      return await migrateLegacyTranscripts(storage, db, {
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
        ...(options?.lockPath === undefined ? {} : { lockPath: options.lockPath }),
      })
    } catch {
      return { total: 0, migrated: 0, failed: 0, skipped: true }
    } finally {
      activeMigration = undefined
    }
  })()
  activeMigration = run
  return run
}
