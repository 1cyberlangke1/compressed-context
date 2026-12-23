/**
 * 进程级压缩与迁移实时进度中心。
 *
 * 输入：服务端压缩主流程、后台迁移器上报的进度事件。
 * 输出：按 sessionID 严格隔离的压缩进度表，以及全局历史索引迁移进度状态。
 * 预期：
 *   - 多会话并发压缩互不干扰，每个 sessionID 独立记录当前阶段（如 原文→T1、T1×3→T2）、
 *     已完成阶段数、预计总阶段数、开始时间戳与运行态；
 *   - 超过 TTL 的残留记录自动失效，防止异常崩溃留下永久卡死的进度条；
 *   - RPC 层监听这里的变化实时推送给 TUI，平时零轮询开销。
 */

import { processRegistry } from "../core/kernel.ts"
import { trimBounded } from "../shared/bounded.ts"
import type { CompactionProgressPayload, MigrationProgressPayload, ProgressGroupKind, ProgressGroupPayload } from "../shared/rpc.ts"

/** 单会话的实时压缩进度快照。 */
export type CompactionProgress = CompactionProgressPayload

/** 历史 transcript 迁移的实时进度快照。 */
export type MigrationProgress = MigrationProgressPayload

/** 统一分组进度项快照。 */
export type GroupProgressItem = ProgressGroupPayload

type CompactionListener = (progress: CompactionProgress) => void
type MigrationListener = (progress: MigrationProgress) => void
type GroupListener = (item: GroupProgressItem) => void

interface ProgressRegistry {
  readonly compaction: Map<string, CompactionProgress>
  readonly compactionListeners: Set<CompactionListener>
  migration: MigrationProgress | undefined
  readonly migrationListeners: Set<MigrationListener>
  readonly groups: Map<string, GroupProgressItem>
  readonly groupListeners: Set<GroupListener>
  readonly groupOwners: Map<string, symbol>
  groupSeq: number
}

const REGISTRY_KEY = Symbol.for("compressed-context.progress.v1")
const PROGRESS_TTL_MS = 15 * 60_000
const MAX_PROGRESS_SESSIONS = 256

function registry(): ProgressRegistry {
  return processRegistry(REGISTRY_KEY, () => ({
    compaction: new Map(),
    compactionListeners: new Set(),
    migration: undefined,
    migrationListeners: new Set(),
    groups: new Map(),
    groupListeners: new Set(),
    groupOwners: new Map(),
    groupSeq: 0,
  }))
}

function clamp01(ratio: number): number {
  return Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0
}

function isFreshProgress(entry: { readonly active: boolean; readonly updatedAt: number }, now = Date.now()): boolean {
  const elapsed = now - entry.updatedAt
  return entry.active && elapsed >= 0 && elapsed <= PROGRESS_TTL_MS
}

function subscribe<T>(set: Set<(value: T) => void>, listener: (value: T) => void): () => void {
  set.add(listener)
  return () => {
    set.delete(listener)
  }
}

function broadcast<T>(set: Set<(value: T) => void>, value: T): void {
  for (const listener of set) {
    try {
      listener(value)
    } catch {
      // 单个监听异常不影响主流程
    }
  }
}

/** 输入：压缩进度快照；输出：无；预期：按 sessionID 写入并广播给所有订阅者。 */
export function publishCompactionProgress(progress: CompactionProgress): void {
  const reg = registry()
  if (progress.active) {
    reg.compaction.set(progress.sessionID, progress)
    trimBounded(reg.compaction, MAX_PROGRESS_SESSIONS)
  } else {
    reg.compaction.delete(progress.sessionID)
  }
  broadcast(reg.compactionListeners, progress)
}

/** 输入：sessionID；输出：无；预期：立即清掉该会话的活跃压缩进度并广播 active=false 给 TUI。 */
export function clearCompactionProgress(sessionID: string): void {
  const reg = registry()
  if (!reg.compaction.has(sessionID)) return
  const now = Date.now()
  publishCompactionProgress({
    sessionID,
    active: false,
    kind: "fold",
    fromTier: 0,
    toTier: 1,
    sourceCount: 0,
    stageIndex: 0,
    estimatedStages: 1,
    completedStages: 0,
    stageStartedAt: now,
    startedAt: now,
    updatedAt: now,
  })
}

/** 输入：sessionID；输出：当前仍在有效期内的压缩进度或 undefined。 */
export function getCompactionProgress(sessionID: string): CompactionProgress | undefined {
  const reg = registry()
  const entry = reg.compaction.get(sessionID)
  if (entry === undefined) return undefined
  if (!isFreshProgress(entry)) {
    reg.compaction.delete(sessionID)
    return undefined
  }
  return entry
}

/** 输入：监听函数；输出：取消订阅函数。 */
export function onCompactionProgress(listener: CompactionListener): () => void {
  return subscribe(registry().compactionListeners, listener)
}

/** 输入：迁移进度快照；输出：无；预期：更新全局迁移状态并广播。 */
export function publishMigrationProgress(progress: MigrationProgress): void {
  const reg = registry()
  reg.migration = progress.active ? progress : undefined
  broadcast(reg.migrationListeners, progress)
}

/** 输入：无；输出：当前活跃的迁移进度或 undefined。 */
export function getMigrationProgress(): MigrationProgress | undefined {
  const reg = registry()
  const entry = reg.migration
  if (entry === undefined) return undefined
  if (!isFreshProgress(entry)) {
    reg.migration = undefined
    return undefined
  }
  return entry
}

/** 输入：监听函数；输出：取消订阅函数。 */
export function onMigrationProgress(listener: MigrationListener): () => void {
  return subscribe(registry().migrationListeners, listener)
}

/** 发布或清除一条统一分组进度条状态并实时广播给所有订阅者（自动附加单调 seq 防同毫秒乱序复活）。 */
function publishGroupProgress(item: GroupProgressItem): void {
  const reg = registry()
  const stamped: GroupProgressItem = {
    ...item,
    ratio: clamp01(item.ratio),
    seq: item.seq ?? ++reg.groupSeq,
  }
  if (stamped.active) {
    reg.groups.set(stamped.id, stamped)
    while (reg.groups.size > MAX_PROGRESS_SESSIONS) {
      const oldest = reg.groups.keys().next().value
      if (oldest === undefined) break
      reg.groups.delete(oldest)
      reg.groupOwners.delete(oldest)
    }
  } else {
    reg.groups.delete(stamped.id)
  }
  broadcast(reg.groupListeners, stamped)
}

/** 读取当前全部有效（未过 TTL）的分组进度项列表。 */
export function getGroupProgressList(): GroupProgressItem[] {
  const reg = registry()
  const now = Date.now()
  const out: GroupProgressItem[] = []
  for (const [id, entry] of reg.groups.entries()) {
    if (!isFreshProgress(entry, now)) {
      reg.groups.delete(id)
      reg.groupOwners.delete(id)
      continue
    }
    out.push(entry)
  }
  return out
}

/** 订阅分组进度变更；返回取消订阅函数。 */
export function onGroupProgress(listener: GroupListener): () => void {
  return subscribe(registry().groupListeners, listener)
}

/** 统一耗时任务包装器：自动登记分组进度并在完成或异常时清理，带 owner 令牌防止同 id 并发互相覆盖。 */
export async function withGroupProgress<T>(
  spec: {
    readonly id: string
    readonly group: ProgressGroupKind
    readonly label: string
    readonly sessionID?: string
  },
  work: (report: (ratio: number, badge?: string, label?: string) => void) => Promise<T>,
): Promise<T> {
  const reg = registry()
  const owner = Symbol(spec.id)
  reg.groupOwners.set(spec.id, owner)
  const startedAt = Date.now()
  let currentLabel = spec.label
  let lastBadge = "0%"
  let lastRatio = 0
  const emit = (active: boolean, ratio: number, badge: string, label: string): void => {
    if (reg.groupOwners.get(spec.id) !== owner) return
    publishGroupProgress({
      id: spec.id,
      group: spec.group,
      label,
      badge,
      ratio,
      active,
      startedAt,
      updatedAt: Date.now(),
      ...(spec.sessionID === undefined ? {} : { sessionID: spec.sessionID }),
    })
  }
  emit(true, 0, lastBadge, currentLabel)
  try {
    return await work((ratio, badge, label) => {
      const clamped = clamp01(ratio)
      lastRatio = clamped
      if (label !== undefined) currentLabel = label
      lastBadge = badge ?? `${Math.round(clamped * 100).toString()}%`
      emit(true, lastRatio, lastBadge, currentLabel)
    })
  } finally {
    if (reg.groupOwners.get(spec.id) === owner) {
      emit(false, 1, "100%", currentLabel)
      reg.groupOwners.delete(spec.id)
    }
  }
}

/** 仅供测试重置进度状态。 */
export function resetProgressRegistryForTest(): void {
  const reg = registry()
  reg.compaction.clear()
  reg.compactionListeners.clear()
  reg.migration = undefined
  reg.migrationListeners.clear()
  reg.groups.clear()
  reg.groupListeners.clear()
  reg.groupOwners.clear()
  reg.groupSeq = 0
}
