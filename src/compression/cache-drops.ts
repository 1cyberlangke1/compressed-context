/**
 * 缓存突变的进程内状态：保存每个会话最近一次「发给上游的原始请求」。
 *
 * 「上一个请求」的判定：只要有上一份抓到的报文就直接对比，不要求 messageID
 * 对齐、也不要求请求类型相同——总有一次请求可以对照，面板要能指出到底哪一段变了。
 * 规则：
 * 1. `http.request` 抓所有非子代理请求的请求体；同一 step 重试时后一次覆盖前一次。
 * 2. `step.ended` / usage 已知时把抓到的请求消费掉，并记下它对应的 ID。
 * 3. 对比对象是「上一次消费的那份报文」，而不是缓存样本数组里的相邻位置。
 *    没有上一份报文时才记 `unknown`，但仍保存当前请求的结构与原文。
 */

import { processRegistry } from "../core/kernel.ts"
import type { CacheSample } from "../shared/cache.ts"
import {
  diffRequests,
  dropPercent,
  outlineAndTreeFromBody,
  requestPreview,
  type CacheDrop,
  type CacheRequestKind,
  type RequestDiff,
} from "../shared/cache-drops.ts"
/** 追踪器最多在内存中保留的会话数；防止长期运行保留上百份超大请求体导致内存膨胀。 */
export const MAX_TRACKED_SESSIONS = 32

/** 追踪器持有的请求体总字节上限（16MB）；超过时按最旧优先淘汰，直到回到上限内。 */
export const MAX_TRACKER_BYTES = 16 * 1024 * 1024

/** 抓到的上游原始请求；messageID 要等 usage 才能确定。 */
export interface CapturedRequest {
  readonly body: string
  readonly at: number
  readonly kind: CacheRequestKind
  /** `providerID/modelID`；用于面板显示这次请求是哪个模型发的。 */
  readonly model?: string
}

/** 已消费的请求：补上它对应的 assistant messageID。 */
export interface ConsumedRequest extends CapturedRequest {
  readonly messageID: string
}

/** 一次 step.ended 能拿到的两段报文；缺哪边就说明对不上。 */
export interface RequestPair {
  readonly current?: CapturedRequest
  readonly previous?: ConsumedRequest
}

/** 会话级请求追踪器；生产环境挂 globalThis，测试可独立创建。 */
export interface DropTracker {
  /** 输入：sessionID + 原始请求；输出：无；预期：同会话覆盖，超过上限只留开头预览。 */
  capture(sessionID: string, request: CapturedRequest): void
  /** 输入：sessionID + 本条 messageID；输出：本轮与上一轮报文，并推进内部状态。 */
  consume(sessionID: string, messageID: string): RequestPair
  /** 输入：sessionID；输出：无；预期：丢弃没等到 usage 的 pending，保留上一份报文继续跨回合对比。 */
  clearPending(sessionID: string): void
  /** 输入：sessionID；输出：无；预期：删会话或关闭功能时清掉全部状态。 */
  forget(sessionID: string): void
  /** 输出：当前持有状态的会话数；用于测试与排障。 */
  size(): number
  /** 输出：当前持有的请求体总字节数（按字符数计，ASCII 报文与字节数相等）；用于测试与排障。 */
  totalBytes(): number
}

/**
 * 输入：可选会话容量上限与总字节上限。
 * 输出：新的独立追踪器。
 * 预期：会话数与总字节双重封顶；超限时按插入顺序淘汰最旧条目（previous 优先于 pending），
 *       生产走 `dropTracker()`，其字节上限为 MAX_TRACKER_BYTES（16MB）。
 */
export function createDropTracker(
  maxSessions: number = MAX_TRACKED_SESSIONS,
  maxBytes: number = MAX_TRACKER_BYTES,
): DropTracker {
  const limit = Number.isFinite(maxSessions) ? Math.max(1, Math.floor(maxSessions)) : MAX_TRACKED_SESSIONS
  const byteLimit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : MAX_TRACKER_BYTES
  const pending = new Map<string, CapturedRequest>()
  const previous = new Map<string, ConsumedRequest>()
  let heldBytes = 0

  /** 输入：报文；输出：其占用的字节数估算（字符数；ASCII 报文与字节数相等，不额外编码分配）。 */
  const bodyBytes = (request: CapturedRequest): number => request.body.length

  /**
   * 输入：目标表 + 会话 + 报文。
   * 输出：无。
   * 预期：同会话覆盖刷新 LRU 顺序并修正总字节；先按会话数上限淘汰，再按字节上限淘汰最旧条目。
   */
  function put<K extends CapturedRequest>(map: Map<string, K>, sessionID: string, request: K): void {
    const replaced = map.get(sessionID)
    if (replaced !== undefined) heldBytes -= bodyBytes(replaced)
    map.delete(sessionID)
    map.set(sessionID, request)
    heldBytes += bodyBytes(request)
    while (map.size > limit) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      const evicted = map.get(oldest)
      map.delete(oldest)
      if (evicted !== undefined) heldBytes -= bodyBytes(evicted)
    }
    pruneBytes()
  }

  /**
   * 输入：无。
   * 输出：无。
   * 预期：总字节超上限时先淘汰 previous 的最旧条目，再淘汰 pending 的最旧条目，
   *       直到回到上限内或表为空；单条超限报文同样被淘汰，保证上限是硬顶。
   */
  function pruneBytes(): void {
    while (heldBytes > byteLimit) {
      const target = previous.size > 0 ? previous : pending
      const oldest = target.keys().next().value
      if (oldest === undefined) break
      const evicted = target.get(oldest)
      target.delete(oldest)
      if (evicted !== undefined) heldBytes -= bodyBytes(evicted)
    }
  }

  /** 输入：目标表 + 会话；输出：被移除的报文（没有则 undefined），并同步总字节。 */
  function remove<K extends CapturedRequest>(map: Map<string, K>, sessionID: string): K | undefined {
    const evicted = map.get(sessionID)
    if (evicted === undefined) return undefined
    map.delete(sessionID)
    heldBytes -= bodyBytes(evicted)
    return evicted
  }

  return {
    capture(sessionID, request) {
      put(pending, sessionID, request)
    },
    consume(sessionID, messageID) {
      const current = remove(pending, sessionID)
      const prev = previous.get(sessionID)
      // 只在抓到报文时推进 previous，避免把「没抓到的空轮」当成新基准。
      if (current !== undefined) put(previous, sessionID, { ...current, messageID })
      return {
        ...(current === undefined ? {} : { current }),
        ...(prev === undefined ? {} : { previous: prev }),
      }
    },
    clearPending(sessionID) {
      remove(pending, sessionID)
    },
    forget(sessionID) {
      remove(pending, sessionID)
      remove(previous, sessionID)
    },
    size() {
      return pending.size + previous.size
    },
    totalBytes() {
      return heldBytes
    },
  }
}

/** 进程级追踪器；热重载与多 location 实例共用一份，避免切实例后丢「上一个」。 */
const TRACKER_KEY = Symbol.for("compressed-context.drop-tracker")

/** 输入：无；输出：进程级追踪器。预期：首次调用创建，之后复用（经内核单例入口）。 */
export function dropTracker(): DropTracker {
  return processRegistry(TRACKER_KEY, () => createDropTracker())
}

/**
 * 输入：上一条样本 + 本条样本 + 报文对 + 阈值 + 本次请求类型。
 * 输出：达到阈值时返回记录；否则 undefined。
 * 预期：跌幅按百分点比较，只记下降；有上一份报文就强制对比，没有才记 `unknown`。
 */
export function planCacheDrop(input: {
  readonly previousSample: CacheSample
  readonly sample: CacheSample
  readonly pair: RequestPair
  readonly kind: CacheRequestKind
  readonly model?: string
  readonly threshold: number
}): CacheDrop | undefined {
  if (
    !Number.isFinite(input.threshold) ||
    !Number.isFinite(input.previousSample.hitRate) ||
    !Number.isFinite(input.sample.hitRate)
  ) {
    return undefined
  }
  const dropPp = dropPercent(input.previousSample.hitRate, input.sample.hitRate)
  if (dropPp < input.threshold) return undefined
  const diff = comparePair(input.pair)
  // primary 请求没有单独的模型参数：从抓到的报文元数据里取。
  const model = input.model ?? input.pair.current?.model
  return {
    messageID: input.sample.messageID,
    at: input.sample.at,
    kind: input.kind,
    ...(model === undefined ? {} : { model }),
    prevMessageID: input.previousSample.messageID,
    prompt: input.sample.input,
    hit: input.sample.cached,
    hitRate: input.sample.hitRate,
    prevPrompt: input.previousSample.input,
    prevHit: input.previousSample.cached,
    prevHitRate: input.previousSample.hitRate,
    dropPp,
    cause: diff.cause,
    ...(diff.breakPoint === undefined ? {} : { breakPoint: diff.breakPoint }),
    ...(diff.appended === undefined ? {} : { appended: diff.appended }),
    ...(diff.outline.length === 0 ? {} : { outline: diff.outline }),
    ...(diff.tree.length === 0 ? {} : { tree: diff.tree }),
    ...(diff.request === undefined ? {} : { request: diff.request }),
  }
}

/**
 * 输入：报文对。
 * 输出：与上一份抓到的报文的差异；没有上一份报文时记 unknown。
 * 预期：两份报文总是强制对比（不检查 messageID / 请求类型）；
 *       只要当前报文存在，就一定带上原始请求原文，面板不会有「没有可展示的请求」。
 */
function comparePair(pair: RequestPair): RequestDiff {
  const current = pair.current
  if (current === undefined) return { cause: "unknown", outline: [], tree: [] }
  const previous = pair.previous
  if (previous === undefined) {
    const parsed = outlineAndTreeFromBody(current.body)
    return { cause: "unknown", outline: parsed.outline, tree: parsed.tree, request: requestPreview(current.body) }
  }
  const diff = diffRequests(previous.body, current.body)
  const fallback =
    diff.outline.length === 0 || diff.tree.length === 0 ? outlineAndTreeFromBody(current.body) : undefined
  return {
    cause: diff.cause,
    ...(diff.breakPoint === undefined ? {} : { breakPoint: diff.breakPoint }),
    ...(diff.appended === undefined ? {} : { appended: diff.appended }),
    outline: diff.outline.length === 0 ? (fallback?.outline ?? []) : diff.outline,
    tree: diff.tree.length === 0 ? (fallback?.tree ?? []) : diff.tree,
    request: diff.request ?? requestPreview(current.body),
  }
}
