import type { Schema } from "effect"

import { setBounded } from "../../shared/bounded.ts"
import { isSessionDeleted } from "../deleted-sessions.ts"
import { parseState } from "./parse.ts"
import { stateKey, type State, type StorageLike } from "./types.ts"

/** 输入：storage + sessionID；输出：状态。 */
export async function loadState(storage: StorageLike, sessionID: string): Promise<State> {
  const cached = readStateCache(storage, sessionID)
  if (cached !== undefined) return cached
  const state = parseState(await storage.get(stateKey(sessionID)))
  rememberStateCache(storage, sessionID, state)
  return state
}

/**
 * 输入：storage + sessionID + 状态；输出：无；预期：写入 JSON 并同步内存缓存；已删会话直接跳过。
 * 仅用于测试/初始化。生产代码必须走 StateStore.transact，否则会和并发事务互相覆盖。
 */
export async function saveState(storage: StorageLike, sessionID: string, state: State): Promise<void> {
  if (isSessionDeleted(sessionID)) return
  await storage.set(stateKey(sessionID), state as unknown as Schema.Json)
  rememberStateCache(storage, sessionID, state)
}

/** 状态读缓存有效期：多 location 共享同一 key 时，最多容忍这个时长的跨实例陈旧。 */
const STATE_CACHE_TTL_MS = 5_000

/** 单个 storage 实例最多缓存多少个会话状态。 */
const MAX_STATE_CACHE_ENTRIES = 256

interface StateCacheEntry {
  readonly at: number
  readonly state: State
}

/** 按 storage 实例隔离；测试替身之间互不串味。 */
const stateCaches = new WeakMap<StorageLike, Map<string, StateCacheEntry>>()

/** 输入：storage；输出：该 storage 的状态缓存。 */
function stateCacheOf(storage: StorageLike): Map<string, StateCacheEntry> {
  let cache = stateCaches.get(storage)
  if (cache === undefined) {
    cache = new Map<string, StateCacheEntry>()
    stateCaches.set(storage, cache)
  }
  return cache
}

/**
 * 输入：storage + sessionID。
 * 输出：仍在有效期内的状态；不存在或过期时 undefined。
 * 预期：context 钩子在毫秒级重复读取时只命中一次底层 storage；
 *       过期后重新读盘，限制跨实例延迟可见的窗口。
 */
function readStateCache(storage: StorageLike, sessionID: string): State | undefined {
  const hit = stateCacheOf(storage).get(sessionID)
  if (hit === undefined) return undefined
  if (Date.now() - hit.at > STATE_CACHE_TTL_MS) {
    stateCacheOf(storage).delete(sessionID)
    return undefined
  }
  return hit.state
}

/** 输入：storage + sessionID + 状态；输出：无；预期：写穿缓存并刷新 LRU 顺序。 */
export function rememberStateCache(storage: StorageLike, sessionID: string, state: State): void {
  setBounded(stateCacheOf(storage), sessionID, { at: Date.now(), state }, MAX_STATE_CACHE_ENTRIES)
}

/** 输入：storage + sessionID；输出：无；预期：会话删除后清掉状态快照，避免读到已删数据。 */
export function forgetStateCache(storage: StorageLike, sessionID: string): void {
  stateCacheOf(storage).delete(sessionID)
}
