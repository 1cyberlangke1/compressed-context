import type { Schema } from "effect"

import {
  parseCacheDropBodies,
  parseCacheDrops,
  type CacheDrop,
  type CacheDropBodies,
} from "../shared/cache-drops.ts"
import { type RequestPair } from "./cache-drops.ts"
import { BODIES_BATCH_SIZE, cacheDropBodiesKey, cacheDropsKey } from "./cache-history-keys.ts"
import { isSessionDeleted } from "./deleted-sessions.ts"
import type { StorageLike } from "./state.ts"

/** 输入：报文对；输出：是否同时拿到当前与上一份报文；预期：缺任何一份都不能生成可对比记录。 */
export function hasRequestPair(pair: RequestPair | undefined): pair is RequestPair & {
  readonly current: NonNullable<RequestPair["current"]>
  readonly previous: NonNullable<RequestPair["previous"]>
} {
  const current = pair?.current
  const previous = pair?.previous
  return current !== undefined && previous !== undefined
}

/** 输入：单条突变记录；输出：拆掉 bodies 后的轻量元数据与原 bodies。 */
function splitDropBodies(drop: CacheDrop): { readonly meta: CacheDrop; readonly bodies?: CacheDropBodies } {
  if (drop.bodies === undefined) return { meta: drop }
  const { bodies, ...meta } = drop
  return { meta, bodies }
}

/**
 * 输入：storage + sessionID + 无 bodies 的突变元数据列表。
 * 输出：补回完整 bodies 后的突变列表。
 * 预期：按批次并发读取对应报文 key，已有内联 bodies 的记录原样保留。
 */
export async function hydrateDropBodies(
  storage: StorageLike,
  sessionID: string,
  drops: readonly CacheDrop[],
): Promise<readonly CacheDrop[]> {
  if (drops.length === 0) return drops
  const out = drops.slice()
  const missing: number[] = []
  for (let index = 0; index < drops.length; index += 1) {
    const item = drops[index]
    if (item !== undefined && item.bodies === undefined) missing.push(index)
  }
  for (let start = 0; start < missing.length; start += BODIES_BATCH_SIZE) {
    const batch = missing.slice(start, start + BODIES_BATCH_SIZE)
    const loaded = await Promise.all(
      batch.map(async (idx) => {
        const drop = out[idx]
        if (drop === undefined) return undefined
        const raw = await storage.get(cacheDropBodiesKey(sessionID, drop.messageID))
        return parseCacheDropBodies(raw)
      }),
    )
    for (let i = 0; i < batch.length; i += 1) {
      const idx = batch[i]
      const bodies = loaded[i]
      if (idx === undefined || bodies === undefined) continue
      const current = out[idx]
      if (current !== undefined) out[idx] = { ...current, bodies }
    }
  }
  return out
}

/**
 * 输入：storage + sessionID + 上限 + 旧版内联 drops（可选）。
 * 输出：拆表里的元数据 drops；若拆表尚未创建则回退到旧版内联记录。
 */
export async function loadDropMetadata(
  storage: StorageLike,
  sessionID: string,
  maxDrops: number,
  legacyDrops: readonly CacheDrop[],
): Promise<readonly CacheDrop[]> {
  const raw = await storage.get(cacheDropsKey(sessionID))
  if (raw !== undefined) return parseCacheDrops(raw, maxDrops)
  return legacyDrops.slice(-Math.max(1, maxDrops))
}

/**
 * 输入：storage + sessionID + 完整突变列表（可能含 bodies）+ 此前存在的 messageID 集合。
 * 输出：无。
 * 预期：只把「尚未落盘」的 messageID 报文写进独立 key（同一 messageID 的报文捕获后不再变化），
 *       元数据全量写进 `cache:drops:<sessionID>`，并清理被淘汰的 bodies key。
 */
export async function writeSplitDrops(
  storage: StorageLike,
  sessionID: string,
  drops: readonly CacheDrop[],
  previousIDs?: ReadonlySet<string>,
  writeBodiesFor?: ReadonlyMap<string, CacheDropBodies>,
): Promise<void> {
  if (isSessionDeleted(sessionID)) return
  const metas: CacheDrop[] = []
  const bodiesToWrite: { readonly id: string; readonly bodies: CacheDropBodies }[] = []
  const kept = new Set<string>()
  for (const drop of drops) {
    kept.add(drop.messageID)
    const { meta, bodies } = splitDropBodies(drop)
    metas.push(meta)
    const explicit = writeBodiesFor?.get(drop.messageID) ?? bodies
    // 已有 messageID 的完整报文不重写：单条可达数百 KB，重复写盘纯属放大。
    const alreadyWritten = previousIDs?.has(drop.messageID) ?? false
    if (explicit !== undefined && !alreadyWritten) bodiesToWrite.push({ id: drop.messageID, bodies: explicit })
  }
  for (let start = 0; start < bodiesToWrite.length; start += BODIES_BATCH_SIZE) {
    const batch = bodiesToWrite.slice(start, start + BODIES_BATCH_SIZE)
    await Promise.all(
      batch.map((entry) =>
        storage.set(cacheDropBodiesKey(sessionID, entry.id), entry.bodies as unknown as Schema.Json),
      ),
    )
  }
  await storage.set(cacheDropsKey(sessionID), metas as unknown as Schema.Json)
  if (previousIDs !== undefined) {
    const evicted: string[] = []
    for (const id of previousIDs) {
      if (!kept.has(id)) evicted.push(id)
    }
    for (let start = 0; start < evicted.length; start += BODIES_BATCH_SIZE) {
      const batch = evicted.slice(start, start + BODIES_BATCH_SIZE)
      await Promise.all(batch.map((id) => storage.remove(cacheDropBodiesKey(sessionID, id))))
    }
  }
}

/**
 * 输入：storage + sessionID + 已存在的突变元数据。
 * 输出：无。
 * 预期：删掉元数据键与每条记录对应的报文键；用于历史被清空的场景。
 */
export async function removeSplitDrops(
  storage: StorageLike,
  sessionID: string,
  drops: readonly CacheDrop[],
): Promise<void> {
  await storage.remove(cacheDropsKey(sessionID))
  for (let start = 0; start < drops.length; start += BODIES_BATCH_SIZE) {
    const batch = drops.slice(start, start + BODIES_BATCH_SIZE)
    await Promise.all(batch.map((drop) => storage.remove(cacheDropBodiesKey(sessionID, drop.messageID))))
  }
}

/** 输入：两组突变记录 + 上限；输出：按 messageID 去重、按时间升序的合并结果。 */
export function mergeCacheDrops(
  legacy: readonly CacheDrop[],
  current: readonly CacheDrop[],
  maxDrops: number,
): readonly CacheDrop[] {
  const merged = new Map<string, CacheDrop>()
  for (const drop of legacy) merged.set(drop.messageID, drop)
  for (const drop of current) merged.set(drop.messageID, drop)
  return [...merged.values()]
    .sort((left, right) => left.at - right.at || left.messageID.localeCompare(right.messageID))
    .slice(-Math.max(1, maxDrops))
}
