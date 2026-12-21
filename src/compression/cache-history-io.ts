import {
  cacheHistoryKey,
  cacheSamplesKey,
  MAX_CACHE_DROPS,
  parseCacheHistory,
  parseCacheSamples,
  type CacheHistory,
} from "../shared/cache.ts"
import { parseCacheDropBodies, parseCacheDrops, type CacheDropBodies } from "../shared/cache-drops.ts"
import { forEachScannedEntry, type ScanStorageLike } from "../shared/scan.ts"
import { hydrateDropBodies, removeSplitDrops, writeSplitDrops } from "./cache-history-drops.ts"
import {
  cacheDropBodiesKey,
  cacheDropBodiesPrefix,
  cacheDropsKey,
  runBatched,
} from "./cache-history-keys.ts"
import { pendingSamples, writeSamplesOnly } from "./cache-history-samples.ts"
import { forgetCacheHistorySession, cacheChains, pendingSampleWrites } from "./cache-history-state.ts"
import { isSessionDeleted } from "./deleted-sessions.ts"
import { withSessionLock } from "./session-lock.ts"
import type { StorageLike } from "./state.ts"

/**
 * 输入：storage + sessionID + 上限。
 * 输出：轻量样本 + 突变元数据（不含完整报文）。
 * 预期：只读 `cache:samples` 与 `cache:drops` 两个键；不触碰旧 history，不补写上下文。
 */
export async function loadCacheHistoryLight(
  storage: StorageLike,
  sessionID: string,
  maxDrops: number = MAX_CACHE_DROPS,
): Promise<CacheHistory> {
  const buffered = pendingSamples(storage, sessionID)
  const [samplesRaw, dropsRaw] = await Promise.all([
    // 有内存待写值时以内存为准，读路径不需要再看旧盘值。
    buffered === undefined ? storage.get(cacheSamplesKey(sessionID)) : Promise.resolve(undefined),
    storage.get(cacheDropsKey(sessionID)),
  ])
  return {
    v: 2,
    samples: buffered ?? parseCacheSamples(samplesRaw),
    drops: parseCacheDrops(dropsRaw, maxDrops),
  }
}

/**
 * 输入：storage + sessionID + messageID。
 * 输出：该条突变记录的完整报文；不存在时 undefined。
 * 预期：优先读独立 body key；旧格式尚未迁移时回退到 history 内联记录。
 */
export async function loadCacheDropBodies(
  storage: StorageLike,
  sessionID: string,
  messageID: string,
): Promise<CacheDropBodies | undefined> {
  const direct = parseCacheDropBodies(await storage.get(cacheDropBodiesKey(sessionID, messageID)))
  if (direct !== undefined) return direct
  const legacy = parseCacheHistory(await storage.get(cacheHistoryKey(sessionID)), MAX_CACHE_DROPS)
  return legacy.drops.find((drop) => drop.messageID === messageID)?.bodies
}

/** 输入：storage + sessionID；输出：该会话的历史（含按需拼回的突变与原文）；缺失或损坏时为空历史。 */
export async function loadCacheHistory(
  storage: StorageLike,
  sessionID: string,
  maxDrops: number = MAX_CACHE_DROPS,
): Promise<CacheHistory> {
  const light = await loadCacheHistoryLight(storage, sessionID, maxDrops)
  if (light.samples.length > 0 || light.drops.length > 0) {
    return {
      v: 2,
      samples: light.samples,
      drops: await hydrateDropBodies(storage, sessionID, light.drops),
    }
  }
  // 兼容旧格式：只有轻量键完全为空时才读旧 history；TUI 走 loadCacheHistoryLight，不受影响。
  const legacy = parseCacheHistory(await storage.get(cacheHistoryKey(sessionID)), maxDrops)
  if (legacy.drops.length > 0) {
    return { v: 2, samples: legacy.samples, drops: await hydrateDropBodies(storage, sessionID, legacy.drops) }
  }
  return legacy
}

/**
 * 输入：storage + sessionID + 历史。
 * 输出：无。
 * 预期：samples 与 drops 两条写链并行启动；drops 只补写新增 messageID 的报文，
 *       已有报文原样保留，被淘汰记录的报文键随元数据一起清理；会话已删除（墓碑命中）时直接跳过。
 */
export async function saveCacheHistory(
  storage: StorageLike,
  sessionID: string,
  history: CacheHistory,
): Promise<void> {
  const pendingBefore = pendingSampleWrites.get(storage)?.sessions.get(sessionID)
  return withSessionLock(cacheChains, sessionID, async () => {
    if (isSessionDeleted(sessionID)) return
    // 先读旧元数据：它的 messageID 集合就是「报文已落盘」的判据。
    const existingRaw = await storage.get(cacheDropsKey(sessionID))
    const existingDrops = parseCacheDrops(existingRaw, MAX_CACHE_DROPS)
    const previousIDs = new Set(existingDrops.map((drop) => drop.messageID))
    const writes: Promise<void>[] = [writeSamplesOnly(storage, sessionID, history.samples)]
    if (history.drops.length > 0) {
      writes.push(writeSplitDrops(storage, sessionID, history.drops, previousIDs))
    } else if (existingRaw !== undefined) {
      writes.push(removeSplitDrops(storage, sessionID, existingDrops))
    }
    await Promise.all(writes)
    const pending = pendingSampleWrites.get(storage)
    const current = pending?.sessions.get(sessionID)
    if (current !== undefined && (current === pendingBefore || current === history.samples)) {
      pending?.sessions.delete(sessionID)
    }
  })
}

/**
 * 输入：storage（可选支持 scan）+ sessionID。
 * 输出：无。
 * 预期：删除该会话的 samples、drops 元数据与全部独立报文 key，不留孤儿数据。
 */
export async function deleteCacheHistoryForSession(
  storage: StorageLike & Partial<ScanStorageLike>,
  sessionID: string,
): Promise<void> {
  // 先丢内存缓冲与迁移标记：删除后任何迟到的 flush 都不该把旧样本写回来。
  forgetCacheHistorySession(storage, sessionID)
  return withSessionLock(cacheChains, sessionID, async () => {
    forgetCacheHistorySession(storage, sessionID)
    const keys = new Set<string>([
      cacheHistoryKey(sessionID),
      cacheSamplesKey(sessionID),
      cacheDropsKey(sessionID),
    ])
    const rawDrops = await storage.get(cacheDropsKey(sessionID)).catch(() => undefined)
    for (const drop of parseCacheDrops(rawDrops, MAX_CACHE_DROPS)) {
      keys.add(cacheDropBodiesKey(sessionID, drop.messageID))
    }
    if (typeof storage.scan === "function") {
      await forEachScannedEntry(storage, cacheDropBodiesPrefix(sessionID), (entry) => {
        keys.add(entry.key)
      })
    }
    await runBatched([...keys], (key) => storage.remove(key))
  })
}
