/**
 * 压缩互斥注册表。
 *
 * 同一插件会按 location 加载多份实例；模块内的 Map 无法跨实例共享。
 * 这里把“正在执行 compaction”和“已发起但钩子还没接手”的状态挂到 `globalThis`
 * 的 Symbol 上，保证同一会话在进程内只入队一次压缩。
 * 所有条目都带时间戳：钩子异常退出留下、永远不会释放的旧条目会按 TTL 自动失效。
 */

import { trimBounded } from "../shared/bounded.ts"
import { processRegistry } from "../core/kernel.ts"
interface RunningEntry {
  /** 最近一次进入/刷新时间；用于 TTL 清理。 */
  readonly at: number
  /** 锁所有权令牌：防止 TTL 过期后迟到的旧 run 误删新 run 的锁。 */
  readonly token: symbol
  /** 内部中止控制器：宿主派发 cancelled/failed 或会话删除时立刻中止在途压缩。 */
  readonly controller: AbortController
}

interface Registry {
  /** 正在执行 compaction 钩子的会话。 */
  readonly running: Map<string, RunningEntry>
  /** 已调用 `session.compact`、钩子尚未接手的会话 → 发起时间。 */
  readonly requested: Map<string, number>
  /** 压缩钩子已原子记录失败并递增 attempts 的会话 → 记录时间（防止随后 session.compaction.failed 重复计数）。 */
  readonly failureRecorded: Map<string, number>
}

const REGISTRY_KEY = Symbol.for("compressed-context.inflight.v2")

/** running 条目最长保留时间；超过视为崩溃残留。 */
const RUNNING_TTL_MS = 30 * 60_000

/** requested 条目最长保留时间；入队到钩子接手通常只有几秒。 */
const REQUESTED_TTL_MS = 10 * 60_000

/** 失败已记录去重标记的最长保留时间（宿主 failed 事件通常在毫秒内到达）。 */
const FAILURE_RECORDED_TTL_MS = 60_000

/** 注册表条目上限，防止异常会话无限堆积。 */
const MAX_INFLIGHT_ENTRIES = 2_000

/** 输入：无；输出：进程级共享注册表。预期：同一个进程只创建一次（经内核 `processRegistry` 单例入口）。 */
function registry(): Registry {
  const reg = processRegistry(REGISTRY_KEY, () => ({
    running: new Map(),
    requested: new Map(),
    failureRecorded: new Map(),
  })) as {
    readonly running: Map<string, RunningEntry>
    readonly requested: Map<string, number>
    failureRecorded?: Map<string, number>
  }
  reg.failureRecorded ??= new Map()
  return reg as Registry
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

/** 输入：sessionID；输出：是否正在压缩。 */
export function isCompactionInFlight(sessionID: string): boolean {
  return liveRunning(sessionID) !== undefined
}

/** 输入：sessionID；输出：是否已有已发起、等待钩子接手的压缩请求。 */
export function isCompactionRequested(sessionID: string): boolean {
  return liveRequested(sessionID)
}

/** 输入：sessionID；输出：所有权令牌（抢锁失败返回 undefined）。 */
export function acquireCompactionLock(sessionID: string): symbol | undefined {
  if (liveRunning(sessionID) !== undefined) return undefined
  const token = Symbol("compaction-lock")
  const reg = registry()
  reg.requested.delete(sessionID)
  reg.failureRecorded.delete(sessionID)
  reg.running.set(sessionID, { at: Date.now(), token, controller: new AbortController() })
  trimBounded(reg.running, MAX_INFLIGHT_ENTRIES)
  return token
}

/** 输入：sessionID + 令牌；输出：当前在途压缩的内部 AbortSignal；令牌不匹配时 undefined。 */
export function getCompactionAbortSignal(sessionID: string, token: symbol): AbortSignal | undefined {
  const entry = liveRunning(sessionID)
  return entry?.token === token ? entry.controller.signal : undefined
}

/** 输入：sessionID；输出：是否触发了在途压缩中止。预期：收到宿主取消/失败事件时立刻叫停后台压缩。 */
export function abortInFlightCompaction(sessionID: string): boolean {
  const entry = liveRunning(sessionID)
  if (entry === undefined) return false
  if (!entry.controller.signal.aborted) {
    entry.controller.abort()
  }
  return true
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
  trimBounded(requested, MAX_INFLIGHT_ENTRIES)
  return true
}

/** 输入：sessionID；输出：无；预期：释放 `tryBeginCompactionRequest` 抢到的发起权。 */
export function endCompactionRequest(sessionID: string): void {
  registry().requested.delete(sessionID)
}

/** 标记本次压缩钩子已递增 attempts 并落盘失败状态，供紧随其后的 `session.compaction.failed` 去重。 */
export function markCompactionFailureRecorded(sessionID: string): void {
  const failureRecorded = registry().failureRecorded
  failureRecorded.set(sessionID, Date.now())
  trimBounded(failureRecorded, MAX_INFLIGHT_ENTRIES)
}

/** 清理会话的失败已记录标记（压缩成功或新一轮开始时调用）。 */
export function clearCompactionFailureRecorded(sessionID: string): void {
  registry().failureRecorded.delete(sessionID)
}

/** 消费一次失败已记录标记；若在 TTL 内命中则返回 true 并清除，否则返回 false。 */
export function consumeCompactionFailureRecorded(sessionID: string): boolean {
  const failureRecorded = registry().failureRecorded
  const at = failureRecorded.get(sessionID)
  if (at === undefined) return false
  failureRecorded.delete(sessionID)
  const elapsed = Date.now() - at
  return elapsed >= 0 && elapsed <= FAILURE_RECORDED_TTL_MS
}

/** 仅限测试使用：清空进程级压缩互斥注册表，防止复用固定 sessionID 的用例互相干扰。 */
export function resetInflightRegistryForTest(): void {
  const reg = registry()
  reg.running.clear()
  reg.requested.clear()
  reg.failureRecorded.clear()
}
