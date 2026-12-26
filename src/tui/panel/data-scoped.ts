import type { Context } from "@opencode/plugin/tui/context"
import { createEffect, createSignal, onCleanup, type Accessor } from "solid-js"

import type { SummaryBlock } from "../../shared/blocks.ts"
import type { CacheSample } from "../../shared/cache.ts"
import type { CacheDrop, CacheDropBodies } from "../../shared/cache-drops.ts"
import { contextRpc, rpcLocation } from "../../shared/rpc.ts"
import type { Settings } from "../../shared/settings.ts"
import { parseStats, STATS_KEY, type ContextStats } from "../../shared/stats.ts"

/** 面板分区各自需要的数据范围；独立 slot 时只拉自己那份。 */
export type PanelDataScope = "all" | "context" | "cache" | "summaries" | "drops"

/** Panel 需要的服务端数据；全部是响应式 accessor。 */
export interface PanelData {
  readonly stats: Accessor<ContextStats | undefined>
  readonly cache: Accessor<readonly CacheSample[]>
  readonly drops: Accessor<readonly CacheDrop[]>
  readonly blocks: Accessor<readonly SummaryBlock[]>
  /** 弹窗选中某条记录后才读取该条完整报文。 */
  readonly loadDropBodies: (messageID: string) => Promise<CacheDropBodies | undefined>
  /** 编辑块成功后手动重拉 active 链。 */
  readonly refreshBlocks: () => Promise<void>
}

interface CacheEntry<T> {
  at: number
  value?: T
  inflight?: Promise<T | undefined>
  gen?: number
}

/** 单个 TUI 会话最多缓存多少个请求结果；防止长跑 TUI 的内存无界增长。 */
const REQUEST_CACHE_MAX_ENTRIES = 64

/** 并发挂载的多个侧栏分区共享同一次 RPC，短暂窗口内复用结果。 */
const REQUEST_CACHE_TTL_MS = 750
/** 旧 history 后台迁移可能耗时数十秒；期间轻量重试，完成后自动显示。 */
const MIGRATION_RETRY_LIMIT = 20
const MIGRATION_RETRY_DELAY_MS = 2_000

const statsRequests = new WeakMap<object, Map<string, CacheEntry<ContextStats>>>()
const cacheRequests = new WeakMap<
  object,
  Map<
    string,
    CacheEntry<{
      readonly samples: readonly CacheSample[]
      readonly drops: readonly CacheDrop[]
      readonly migrating?: boolean
    }>
  >
>()
const blockRequests = new WeakMap<object, Map<string, CacheEntry<readonly SummaryBlock[]>>>()

/** 输入：按 client 隔离的缓存表 + client；输出：该 TUI 实例自己的缓存表。 */
function scopedCache<T>(
  registry: WeakMap<object, Map<string, CacheEntry<T>>>,
  client: object,
): Map<string, CacheEntry<T>> {
  let cache = registry.get(client)
  if (cache === undefined) {
    cache = new Map<string, CacheEntry<T>>()
    registry.set(client, cache)
  }
  return cache
}

let nextGen = 0

/** 输入：缓存表 + key；输出：无；预期：把条目标记为过期并推进代次，防止旧飞行请求写回缓存。 */
function invalidate<T>(cache: Map<string, CacheEntry<T>>, key: string): void {
  const entry = cache.get(key)
  if (entry !== undefined) {
    entry.at = 0
    delete entry.inflight
    entry.gen = ++nextGen
  }
}

/** 输入：任意缓存表；输出：无；预期：按插入顺序淘汰最老条目，保持有界。 */
function trimCache<T>(cache: Map<string, CacheEntry<T>>): void {
  while (cache.size > REQUEST_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

/**
 * 输入：缓存表 + key + 加载函数。
 * 输出：加载结果；失败时 undefined。
 * 预期：同 key 并发只发一次 RPC；TTL 内直接复用；失败不缓存，下次可重试；失效后旧请求不覆盖新缓存。
 */
function cachedRequest<T>(
  cache: Map<string, CacheEntry<T>>,
  key: string,
  load: () => Promise<T | undefined>,
): Promise<T | undefined> {
  const now = Date.now()
  const entry = cache.get(key)
  if (entry?.inflight !== undefined) return entry.inflight
  if (entry?.value !== undefined && now >= entry.at && now - entry.at < REQUEST_CACHE_TTL_MS) {
    return Promise.resolve(entry.value)
  }
  const gen = ++nextGen
  const inflight = load()
    .then((value) => {
      const current = cache.get(key)
      if (current?.gen !== gen) {
        return current?.inflight ?? Promise.resolve(undefined)
      }
      if (value !== undefined) {
        cache.delete(key)
        cache.set(key, { at: Date.now(), value, gen })
        trimCache(cache)
      } else if (current.inflight === inflight) {
        // load 内部吞错返回 undefined 时必须清掉 inflight，避免后续永远命中已完结的 undefined Promise。
        cache.delete(key)
      }
      return value
    })
    .catch(() => {
      const current = cache.get(key)
      if (current?.gen === gen && current.inflight === inflight) cache.delete(key)
      return undefined
    })
  cache.set(key, { at: entry?.at ?? 0, inflight, gen })
  return inflight
}

/**
 * 输入：TUI 上下文 + sessionID + 设置 accessor。
 * 输出：统计 / 缓存历史 / 摘要块。
 * 预期：挂载时拉取，usage/compaction/idle 时刷新；设置开关变化时重新拉取。
 */
export function usePanelData(input: {
  readonly context: Context
  readonly sessionID: string
  readonly settings: Accessor<Settings>
  readonly scope?: PanelDataScope
}): PanelData {
  const scope = input.scope ?? "all"
  const needStats = scope === "all" || scope === "context"
  const needCache = scope === "all" || scope === "cache" || scope === "drops"
  const needBlocks = scope === "all" || scope === "summaries"
  const [stats, setStats] = createSignal<ContextStats>()
  const [cache, setCache] = createSignal<readonly CacheSample[]>([])
  const [drops, setDrops] = createSignal<readonly CacheDrop[]>([])
  const [blocks, setBlocks] = createSignal<readonly SummaryBlock[]>([])
  const rpc = () => contextRpc(input.context.client)
  const statsCache = scopedCache(statsRequests, input.context.client)
  const historyCache = scopedCache(cacheRequests, input.context.client)
  const blocksCache = scopedCache(blockRequests, input.context.client)
  const key = input.sessionID
  const lifecycle = { disposed: false }
  const isDisposed = (): boolean => lifecycle.disposed
  let cacheRetryTimer: ReturnType<typeof setTimeout> | undefined
  let cacheRetryCount = 0
  let cacheSeq = 0
  let blocksSeq = 0
  let statsSeq = 0

  const clearRetryTimer = (): void => {
    if (cacheRetryTimer === undefined) return
    clearTimeout(cacheRetryTimer)
    cacheRetryTimer = undefined
  }

  const loadCached = <T,>(
    cache: Map<string, CacheEntry<T>>,
    load: () => Promise<T>,
  ): Promise<T | undefined> =>
    cachedRequest(cache, key, async () => {
      try {
        return await load()
      } catch {
        return undefined
      }
    })

  /** 输入：无；输出：无；预期：从服务端拉取该会话持久化的缓存历史与突变记录。 */
  const refreshCache = async (): Promise<void> => {
    if (isDisposed() || !needCache) return
    const seq = ++cacheSeq
    const got = await loadCached(historyCache, () =>
      rpc().cacheHistoryGet({ sessionID: key }, rpcLocation(input.context, key)),
    )
    if (isDisposed() || seq !== cacheSeq || got === undefined) return
    setCache(got.samples)
    setDrops(got.drops)
    // 旧 history 正在后台拆表：短暂重试几次，让完整历史自动出现，不需要用户重开面板。
    if (
      got.migrating === true &&
      got.samples.length === 0 &&
      cacheRetryCount < MIGRATION_RETRY_LIMIT
    ) {
      cacheRetryCount += 1
      clearRetryTimer()
      cacheRetryTimer = setTimeout(() => {
        cacheRetryTimer = undefined
        invalidate(historyCache, key)
        void refreshCache()
      }, MIGRATION_RETRY_DELAY_MS)
    } else {
      cacheRetryCount = 0
      clearRetryTimer()
    }
  }

  /** 输入：突变 messageID；输出：该条完整报文；预期：按需请求，失败时返回 undefined。 */
  const loadDropBodies = async (messageID: string): Promise<CacheDropBodies | undefined> => {
    if (isDisposed()) return undefined
    try {
      return await rpc().cacheDropBodiesGet({ sessionID: key, messageID }, rpcLocation(input.context, key))
    } catch {
      return undefined
    }
  }

  /** 输入：无；输出：无；预期：从服务端拉取 active 摘要链。 */
  const refreshBlocks = async (): Promise<void> => {
    if (isDisposed() || !needBlocks || !input.settings().showSummaries) return
    const seq = ++blocksSeq
    invalidate(blocksCache, key)
    const next = await loadCached(blocksCache, async () =>
      (await rpc().blocksGet({ sessionID: key }, rpcLocation(input.context, key))).blocks,
    )
    if (!isDisposed() && seq === blocksSeq && next !== undefined) setBlocks(next)
  }

  /** 输入：无；输出：无；预期：优先通过服务端 RPC 重算最新统计，不可用时退回 session metadata。 */
  const refresh = async (): Promise<void> => {
    if (isDisposed() || !needStats) return
    const seq = ++statsSeq
    const got = await loadCached(statsCache, async () =>
      (await rpc().statsGet({ sessionID: key }, rpcLocation(input.context, key))).stats,
    )
    if (isDisposed() || seq !== statsSeq) return
    if (got !== undefined) {
      setStats(got)
      return
    }
    try {
      const info = await input.context.client.session.get({ sessionID: key })
      if (!isDisposed() && seq === statsSeq) setStats(parseStats(info.metadata?.[STATS_KEY]))
    } catch {
      // 统计缺失不影响主界面，保持上一次的值
    }
  }

  const wantsCache = (): boolean =>
    input.settings().showCacheChart || input.settings().showCacheLog || input.settings().showCacheDrops

  // 显示开关变化时重新拉取；首次挂载也会跑一次。
  createEffect(() => { if (wantsCache()) void refreshCache() })
  createEffect(() => { if (input.settings().showSummaries) void refreshBlocks() })
  createEffect(() => { void refresh() })

  onCleanup(
    input.context.data.on("session.usage.updated", (event) => {
      if (event.data.sessionID !== key) return
      if (needStats) {
        invalidate(statsCache, key)
        void refresh()
      }
      // 缓存历史由服务端在 usage.updated 时补写；这里同步刷新面板。
      if (needCache && wantsCache()) {
        invalidate(historyCache, key)
        void refreshCache()
      }
    }),
  )
  // 四个“会话状态落定”事件的刷新动作完全相同，合并为一个处理器循环订阅，避免四份重复闭包。
  const onSessionSettled = (event: { readonly data: { readonly sessionID: string } }): void => {
    if (event.data.sessionID !== key) return
    if (needStats) {
      invalidate(statsCache, key)
      void refresh()
    }
    if (needCache && wantsCache()) {
      invalidate(historyCache, key)
      void refreshCache()
    }
    if (needBlocks) {
      invalidate(blocksCache, key)
      void refreshBlocks()
    }
  }
  for (const type of [
    "session.compaction.ended",
    "session.execution.succeeded",
    "session.revert.committed",
  ] as const) {
    onCleanup(input.context.data.on(type, onSessionSettled))
  }
  onCleanup(
    input.context.data.on("session.metadata.updated", (event) => {
      if (event.data.sessionID !== key || !needStats) return
      const next = parseStats(event.data.metadata[STATS_KEY])
      if (next !== undefined) {
        statsSeq += 1
        invalidate(statsCache, key)
        setStats(next)
      }
    }),
  )
  onCleanup(() => {
    lifecycle.disposed = true
    clearRetryTimer()
  })

  return { stats, cache, drops, blocks, loadDropBodies, refreshBlocks }
}
