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

/** 单会话的实时压缩进度快照。 */
export interface CompactionProgress {
  readonly sessionID: string
  readonly active: boolean
  /** 当前阶段类型：fold = 原文→T1；merge = T(n)×k→T(n+1)。 */
  readonly kind: "fold" | "merge"
  /** 源层级：0 表示原文，1..N 表示 T1..TN。 */
  readonly fromTier: number
  /** 目标层级：1..N 表示 T1..TN。 */
  readonly toTier: number
  /** 合并的源块数量（fold 时为消息条数或 0，merge 时为参与合并的块数）。 */
  readonly sourceCount: number
  /** 当前正在执行的阶段序号（1-based）。 */
  readonly stageIndex: number
  /** 预估总阶段数（动态更新，保证 >= stageIndex）。 */
  readonly estimatedStages: number
  /** 已成功完成的阶段数（供安慰进度条跳跃锚定）。 */
  readonly completedStages: number
  /** 当前阶段开始时间戳（ms），供前端计算渐近曲线。 */
  readonly stageStartedAt: number
  /** 整次压缩开始时间戳（ms）。 */
  readonly startedAt: number
  /** 最后更新时间（ms）。 */
  readonly updatedAt: number
  /** 可选简要状态提示（如部分成功回收）。 */
  readonly note?: string
}

/** 历史 transcript 迁移的实时进度快照。 */
export interface MigrationProgress {
  readonly active: boolean
  readonly total: number
  readonly migrated: number
  readonly failed: number
  readonly startedAt: number
  readonly updatedAt: number
  readonly done: boolean
}

type CompactionListener = (progress: CompactionProgress) => void
type MigrationListener = (progress: MigrationProgress) => void

interface ProgressRegistry {
  readonly compaction: Map<string, CompactionProgress>
  readonly compactionListeners: Set<CompactionListener>
  migration: MigrationProgress | undefined
  readonly migrationListeners: Set<MigrationListener>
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
  }))
}

function trimCompactionMap(map: Map<string, CompactionProgress>): void {
  while (map.size > MAX_PROGRESS_SESSIONS) {
    const oldest = map.keys().next().value
    if (oldest === undefined) return
    map.delete(oldest)
  }
}

/** 输入：压缩进度快照；输出：无；预期：按 sessionID 写入并广播给所有订阅者。 */
export function publishCompactionProgress(progress: CompactionProgress): void {
  const reg = registry()
  if (progress.active) {
    reg.compaction.set(progress.sessionID, progress)
    trimCompactionMap(reg.compaction)
  } else {
    reg.compaction.delete(progress.sessionID)
  }
  for (const listener of reg.compactionListeners) {
    try {
      listener(progress)
    } catch {
      // 单个监听异常不影响压缩主流程
    }
  }
}

/** 输入：sessionID；输出：当前仍在有效期内的压缩进度或 undefined。 */
export function getCompactionProgress(sessionID: string): CompactionProgress | undefined {
  const reg = registry()
  const entry = reg.compaction.get(sessionID)
  if (entry === undefined) return undefined
  const elapsed = Date.now() - entry.updatedAt
  if (!entry.active || elapsed < 0 || elapsed > PROGRESS_TTL_MS) {
    reg.compaction.delete(sessionID)
    return undefined
  }
  return entry
}

/** 输入：监听函数；输出：取消订阅函数。 */
export function onCompactionProgress(listener: CompactionListener): () => void {
  const reg = registry()
  reg.compactionListeners.add(listener)
  return () => {
    reg.compactionListeners.delete(listener)
  }
}

/** 输入：迁移进度快照；输出：无；预期：更新全局迁移状态并广播。 */
export function publishMigrationProgress(progress: MigrationProgress): void {
  const reg = registry()
  reg.migration = progress.active ? progress : undefined
  for (const listener of reg.migrationListeners) {
    try {
      listener(progress)
    } catch {
      // ignore
    }
  }
}

/** 输入：无；输出：当前活跃的迁移进度或 undefined。 */
export function getMigrationProgress(): MigrationProgress | undefined {
  const reg = registry()
  const entry = reg.migration
  if (entry === undefined) return undefined
  const elapsed = Date.now() - entry.updatedAt
  if (!entry.active || elapsed < 0 || elapsed > PROGRESS_TTL_MS) {
    reg.migration = undefined
    return undefined
  }
  return entry
}

/** 输入：监听函数；输出：取消订阅函数。 */
export function onMigrationProgress(listener: MigrationListener): () => void {
  const reg = registry()
  reg.migrationListeners.add(listener)
  return () => {
    reg.migrationListeners.delete(listener)
  }
}

/** 仅供测试重置进度状态。 */
export function resetProgressRegistryForTest(): void {
  const reg = registry()
  reg.compaction.clear()
  reg.compactionListeners.clear()
  reg.migration = undefined
  reg.migrationListeners.clear()
}
