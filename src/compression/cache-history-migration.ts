import { addBounded } from "../shared/bounded.ts"
import {
  cacheHistoryKey,
  cacheSamplesKey,
  MAX_CACHE_DROPS,
  normalizeCacheSamples,
  parseCacheHistory,
  parseCacheSamples,
} from "../shared/cache.ts"
import { parseCacheDrops } from "../shared/cache-drops.ts"
import { mergeCacheDrops, writeSplitDrops } from "./cache-history-drops.ts"
import { cacheDropsKey } from "./cache-history-keys.ts"
import { writeSamplesOnly } from "./cache-history-samples.ts"
import { cacheChains, migrationState } from "./cache-history-state.ts"
import { isSessionDeleted } from "./deleted-sessions.ts"
import { withSessionLock } from "./session-lock.ts"
import type { StorageLike } from "./state.ts"

/** 迁移标记集合上限；长进程里会话数无限增长，只保留最近确认过的。 */
const MAX_TRACKED_MIGRATIONS = 2_000

/**
 * 输入：storage + sessionID + 记录上限。
 * 输出：无。
 * 预期：把旧 `cache:history` 里的 samples 与内联 drops 完整拆到轻量键和独立报文键，
 *       合并期间新写入的数据，成功后删除旧 key；失败时保留旧 key，下次重试。
 */
export async function migrateLegacyCacheHistory(
  storage: StorageLike,
  sessionID: string,
  maxDrops: number = MAX_CACHE_DROPS,
): Promise<void> {
  const raw = await storage.get(cacheHistoryKey(sessionID))
  if (raw === undefined) return
  const legacy = parseCacheHistory(raw, maxDrops)

  await withSessionLock(cacheChains, sessionID, async () => {
    if (isSessionDeleted(sessionID)) return
    const [samplesRaw, dropsRaw] = await Promise.all([
      storage.get(cacheSamplesKey(sessionID)),
      storage.get(cacheDropsKey(sessionID)),
    ])
    const samples = normalizeCacheSamples([
      ...legacy.samples,
      ...parseCacheSamples(samplesRaw),
    ])
    const currentDrops = parseCacheDrops(dropsRaw, maxDrops)
    const drops = mergeCacheDrops(legacy.drops, currentDrops, maxDrops)
    await writeSamplesOnly(storage, sessionID, samples)
    if (drops.length > 0) {
      const previousIDs = new Set(currentDrops.map((item) => item.messageID))
      await writeSplitDrops(storage, sessionID, drops, previousIDs)
    }
    await storage.remove(cacheHistoryKey(sessionID))
  })
}

/**
 * 输入：storage + sessionID + 上限。
 * 输出：无。
 * 预期：同一会话同一时刻最多跑一个后台迁移；读旧 key 与热路径写入互不阻塞，
 *       迁移成功后登记 checked，避免每次 step 重复读取巨型对象。
 */
export function scheduleLegacyMigration(
  storage: StorageLike,
  sessionID: string,
  maxDrops: number = MAX_CACHE_DROPS,
): boolean {
  const state = migrationState(storage)
  if (state.inFlight.has(sessionID) || state.checked.has(sessionID)) return false
  state.inFlight.add(sessionID)
  void migrateLegacyCacheHistory(storage, sessionID, maxDrops)
    .then(() => {
      addBounded(state.checked, sessionID, MAX_TRACKED_MIGRATIONS)
    })
    .catch(() => {
      // 读失败不标记：下次 step 或面板刷新再试。
    })
    .finally(() => {
      state.inFlight.delete(sessionID)
    })
  return true
}
