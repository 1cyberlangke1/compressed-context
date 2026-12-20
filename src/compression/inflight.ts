/**
 * 压缩互斥注册表。
 *
 * 同一插件会按 location 加载多份实例；模块内的 Map 无法跨实例共享。
 * 这里把“正在执行 compaction”和“已发起但钩子还没接手”的状态挂到 `globalThis`
 * 的 Symbol 上，保证同一会话在进程内只入队一次压缩。
 * 所有条目都带时间戳：钩子异常退出留下、永远不会释放的旧条目会按 TTL 自动失效。
 */

import { processRegistry } from "../core/kernel.ts"
interface RunningEntry {
  /** 嵌套深度：钩子重入时最后一个离开者才真正清除。 */
  readonly depth: number
  /** 最近一次进入/刷新时间；用于 TTL 清理。 */
  readonly at: number
  /** 锁所有权令牌：防止 TTL 过期后迟到的旧 run 误删新 run 的锁。 */
  readonly token?: symbol
}

interface Registry {
  /** 正在执行 compaction 钩子的会话。 */
  readonly running: Map<string, RunningEntry>
  /** 已调用 `session.compact`、钩子尚未接手的会话 → 发起时间。 */
  readonly requested: Map<string, number>
}

const REGISTRY_KEY = Symbol.for("compressed-context.inflight.v2")

/** running 条目最长保留时间；超过视为崩溃残留。 */
const RUNNING_TTL_MS = 30 * 60_000

/** requested 条目最长保留时间；入队到钩子接手通常只有几秒。 */
const REQUESTED_TTL_MS = 10 * 60_000

/** 注册表条目上限，防止异常会话无限堆积。 */
const MAX_INFLIGHT_ENTRIES = 2_000

/** 输入：无；输出：进程级共享注册表。预期：同一个进程只创建一次（经内核 `processRegistry` 单例入口）。 */
function registry(): Registry {
  return processRegistry(REGISTRY_KEY, () => ({ running: new Map(), requested: new Map() }))
}

/** 输入：Map；输出：无；预期：超过上限时按插入顺序丢最老的条目。 */
function trimSize(map: Map<string, unknown>): void {
  while (map.size > MAX_INFLIGHT_ENTRIES) {
    const oldest = map.keys().next().value
    if (oldest === undefined) return
    map.delete(oldest)
  }
}

/** 输入：sessionID；输出：未过期的 running 条目；过期条目顺手删掉。 */
function liveRunning(sessionID: string): RunningEntry | undefined {
  const running = registry().running
  const entry = running.get(sessionID)
  if (entry === undefined) return undefined
  const elapsed = Date.now() - entry.at
  if (elapsed < 0 || elapsed > RUNNING_TTL_MS) {
    running.delete(sessionID)
    return undefined
  }
  return entry
}

/** 输入：sessionID；输出：仍在有效期内的发起记录；过期条目顺手删掉。 */
function liveRequested(sessionID: string): boolean {
  const requested = registry().requested
  const at = requested.get(sessionID)
  if (at === undefined) return false
  const elapsed = Date.now() - at
  if (elapsed < 0 || elapsed > REQUESTED_TTL_MS) {
    requested.delete(sessionID)
    return false
  }
  return true
}

/**
 * 输入：sessionID + 是否进入压缩。
 * 输出：无。
 * 预期：active=true 时深度 +1 并刷新时间；false 时 -1，最后一个离开者才真正清除。
 */
export function markCompactionInFlight(sessionID: string, active: boolean): void {
  const running = registry().running
  const existing = liveRunning(sessionID)
  const tokenPart = existing?.token !== undefined ? { token: existing.token } : {}
  if (active) {
    const current = existing?.depth ?? 0
    running.set(sessionID, { depth: current + 1, at: Date.now(), ...tokenPart })
    trimSize(running)
    return
  }
  const current = existing?.depth ?? 0
  if (current <= 1) running.delete(sessionID)
  else running.set(sessionID, { depth: current - 1, at: Date.now(), ...tokenPart })
}

/** 输入：sessionID；输出：是否正在压缩。 */
export function isCompactionInFlight(sessionID: string): boolean {
  return liveRunning(sessionID) !== undefined
}

/**
 * 输入：sessionID；输出：本次是否抢到 compaction 钩子的执行权。
 * 预期：另一个实例已经在生成摘要时返回 false；抢到后必须调用 `endCompaction`。
 */
export function tryBeginCompaction(sessionID: string): boolean {
  return acquireCompactionLock(sessionID) !== undefined
}

/** 输入：sessionID；输出：所有权令牌（抢锁失败返回 undefined）。 */
export function acquireCompactionLock(sessionID: string): symbol | undefined {
  if (liveRunning(sessionID) !== undefined) return undefined
  const token = Symbol("compaction-lock")
  const running = registry().running
  running.set(sessionID, { depth: 1, at: Date.now(), token })
  trimSize(running)
  return token
}

/** 输入：sessionID + 令牌；输出：当前令牌是否仍持有有效锁。 */
export function isCompactionLockOwner(sessionID: string, token: symbol): boolean {
  return liveRunning(sessionID)?.token === token
}

/** 输入：sessionID + 令牌；输出：是否刷新成功；预期：长链路多级压缩每阶段续期，避免误触 30 分钟 TTL。 */
export function refreshCompactionLock(sessionID: string, token: symbol): boolean {
  const running = registry().running
  const entry = liveRunning(sessionID)
  if (entry?.token !== token) return false
  running.set(sessionID, { ...entry, at: Date.now() })
  return true
}

/** 输入：sessionID + 可选令牌；输出：无；预期：传令牌时仅当仍持有该令牌才释放，防止旧 run 误删新锁。 */
export function endCompaction(sessionID: string, token?: symbol): void {
  const running = registry().running
  if (token !== undefined && running.get(sessionID)?.token !== token) {
    return
  }
  running.delete(sessionID)
}

/**
 * 输入：sessionID；输出：是否抢到本次 `session.compact` 的发起权。
 * 预期：另一个实例已经发起、钩子尚未接手时返回 false；抢到后必须释放。
 */
export function tryBeginCompactionRequest(sessionID: string): boolean {
  if (liveRequested(sessionID) || liveRunning(sessionID) !== undefined) return false
  const requested = registry().requested
  requested.set(sessionID, Date.now())
  trimSize(requested)
  return true
}

/** 输入：sessionID；输出：无；预期：释放 `tryBeginCompactionRequest` 抢到的发起权。 */
export function endCompactionRequest(sessionID: string): void {
  registry().requested.delete(sessionID)
}
