import type { Schema } from "effect"

import {
  cacheSamplesKey,
  normalizeCacheSamples,
  parseCacheSamples,
  type CacheSample,
} from "../shared/cache.ts"
import { isSessionDeleted } from "./deleted-sessions.ts"
import { withSessionLock } from "./session-lock.ts"
import {
  cacheChains,
  pendingSampleWrites,
  pendingWritesFor,
  type PendingSampleWrites,
} from "./cache-history-state.ts"
import type { StorageLike } from "./state.ts"

/** 样本写合并延迟；毫秒。定时器 unref，不阻止进程退出。 */
const SAMPLE_FLUSH_DELAY_MS = 1_000

/** 输入：storage + 会话；输出：尚未落盘的最新样本；没有时 undefined。 */
export function pendingSamples(storage: StorageLike, sessionID: string): readonly CacheSample[] | undefined {
  return pendingSampleWrites.get(storage)?.sessions.get(sessionID)
}

/** 输入：storage + 待写容器；输出：无；预期：已有定时器时不重复排期。 */
function scheduleSampleFlush(storage: StorageLike, pending: PendingSampleWrites): void {
  if (pending.timer !== undefined) return
  pending.timer = setTimeout(() => {
    pending.timer = undefined
    void flushAllCacheHistorySamples(storage)
  }, SAMPLE_FLUSH_DELAY_MS)
  // 后台兜底 flush 不该拖住进程退出；显式 flush 点仍会立即写。
  pending.timer.unref()
}

/** 输入：storage + 会话 + 新样本；输出：无；预期：只更新内存并排一次延迟落盘。 */
export function stashSamples(storage: StorageLike, sessionID: string, samples: readonly CacheSample[]): void {
  const pending = pendingWritesFor(storage)
  pending.sessions.set(sessionID, samples)
  scheduleSampleFlush(storage, pending)
}

/** 输入：两组样本；输出：是否逐条一致。 */
export function samplesEqual(left: readonly CacheSample[], right: readonly CacheSample[]): boolean {
  if (left.length !== right.length) return false
  return left.every((sample, index) => {
    const other = right[index]
    if (other === undefined) return false
    return (
      sample.messageID === other.messageID &&
      sample.at === other.at &&
      sample.input === other.input &&
      sample.output === other.output &&
      sample.cached === other.cached &&
      sample.hitRate === other.hitRate
    )
  })
}

/**
 * 输入：storage + sessionID + 样本列表。
 * 输出：无。
 * 预期：只写轻量的 `cache:samples:<sessionID>`，常规 step 不再读写旧 history 巨型对象。
 */
export async function writeSamplesOnly(
  storage: StorageLike,
  sessionID: string,
  samples: readonly CacheSample[],
): Promise<void> {
  if (isSessionDeleted(sessionID)) return
  await storage.set(cacheSamplesKey(sessionID), samples as unknown as Schema.Json)
}

/**
 * 输入：storage + sessionID。
 * 输出：无。
 * 预期：把该会话内存里的样本与磁盘上的样本合并后落盘；期间新增的样本保留在内存等待下一轮。
 */
export async function flushCacheHistorySamples(storage: StorageLike, sessionID: string): Promise<void> {
  const pending = pendingSampleWrites.get(storage)
  const buffered = pending?.sessions.get(sessionID)
  if (pending === undefined || buffered === undefined) return
  try {
    await withSessionLock(cacheChains, sessionID, async () => {
      if (isSessionDeleted(sessionID)) return
      const disk = parseCacheSamples(await storage.get(cacheSamplesKey(sessionID)))
      // 内存在前：同 messageID 去重时保留内存里的较新记录；磁盘上的旧格式迁移结果不丢。
      const merged = normalizeCacheSamples([...buffered, ...disk])
      await writeSamplesOnly(storage, sessionID, merged)
      if (pending.sessions.get(sessionID) === buffered) pending.sessions.delete(sessionID)
    })
  } catch {
    // best effort：写失败保留内存值，下次 flush 或 idle 再试
  }
}

/** 输入：storage；输出：无；预期：一次落盘该实例所有会话的待写样本。 */
export async function flushAllCacheHistorySamples(storage: StorageLike): Promise<void> {
  const pending = pendingSampleWrites.get(storage)
  if (pending === undefined) return
  if (pending.timer !== undefined) {
    clearTimeout(pending.timer)
    pending.timer = undefined
  }
  const sessionIDs = [...pending.sessions.keys()]
  await Promise.all(sessionIDs.map((sessionID) => flushCacheHistorySamples(storage, sessionID)))
}
