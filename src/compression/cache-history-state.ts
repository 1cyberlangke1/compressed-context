import type { CacheSample } from "../shared/cache.ts"
import { sessionChains } from "./session-lock.ts"
import type { StorageLike } from "./state.ts"

/** 缓存历史读改写串行链；与压缩状态锁分开。 */
export const cacheChains = sessionChains(Symbol.for("compressed-context.cache-history"))

/** 每个会话待落盘的样本；写盘前读仍以它为准，保证面板看到最新值。 */
export interface PendingSampleWrites {
  readonly sessions: Map<string, readonly CacheSample[]>
  timer: ReturnType<typeof setTimeout> | undefined
}

/** 按 storage 实例隔离的待写样本；storage 本身被回收时整块释放。 */
export const pendingSampleWrites = new WeakMap<StorageLike, PendingSampleWrites>()

/** 输入：storage；输出：该实例的待写样本容器（按需创建）。 */
export function pendingWritesFor(storage: StorageLike): PendingSampleWrites {
  let pending = pendingSampleWrites.get(storage)
  if (pending === undefined) {
    pending = { sessions: new Map<string, readonly CacheSample[]>(), timer: undefined }
    pendingSampleWrites.set(storage, pending)
  }
  return pending
}

/** 旧 `cache:history` 迁移状态；按 storage 实例隔离，避免测试之间共享。 */
export const legacyMigrations = new WeakMap<
  StorageLike,
  { readonly inFlight: Set<string>; readonly checked: Set<string> }
>()

/** 输入：storage；输出：该 storage 的旧格式迁移状态。预期：测试与多实例互不串味。 */
export function migrationState(storage: StorageLike): {
  readonly inFlight: Set<string>
  readonly checked: Set<string>
} {
  let state = legacyMigrations.get(storage)
  if (state === undefined) {
    state = { inFlight: new Set<string>(), checked: new Set<string>() }
    legacyMigrations.set(storage, state)
  }
  return state
}

/**
 * 输入：storage + sessionID。
 * 输出：无。
 * 预期：会话删除/迁走后丢弃内存样本与迁移标记，避免墓碑之后又写出旧数据或内存残留。
 */
export function forgetCacheHistorySession(storage: StorageLike, sessionID: string): void {
  pendingSampleWrites.get(storage)?.sessions.delete(sessionID)
  const state = legacyMigrations.get(storage)
  state?.checked.delete(sessionID)
  state?.inFlight.delete(sessionID)
}
