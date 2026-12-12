import type { Plugin } from "@opencode/plugin"
import type { Schema } from "effect"

import { addBounded } from "../shared/bounded.ts"
import {
  appendCacheSamples,
  cacheHistoryKey,
  cacheSamplesKey,
  MAX_CACHE_DROPS,
  normalizeCacheSamples,
  parseCacheHistory,
  parseCacheSamples,
  sampleFromTokens,
  type CacheHistory,
  type CacheSample,
  type StepTokens,
} from "../shared/cache.ts"
import {
  appendCacheDrop,
  cacheDropsEqual,
  parseCacheDropBodies,
  parseCacheDrops,
  type CacheDrop,
  type CacheDropBodies,
  type CacheRequestKind,
} from "../shared/cache-drops.ts"
import { forEachScannedEntry, type ScanStorageLike } from "../shared/scan.ts"
import { dropTracker, planCacheDrop, type RequestPair } from "./cache-drops.ts"
import { isSessionDeleted } from "./deleted-sessions.ts"
import { sessionChains, withSessionLock } from "./session-lock.ts"
import { loadServerSettings } from "./settings.ts"
import type { StorageLike } from "./state.ts"

/** 缓存历史读改写串行链；与压缩状态锁分开。 */
const cacheChains = sessionChains(Symbol.for("compressed-context.cache-history"))

/** 突变元数据列表键前缀（不含大报文 bodies，仅在发生突变时读写）。 */
export const CACHE_DROPS_PREFIX = "cache:drops:"

/** 单条突变完整报文键前缀（按 messageID 独立落盘，只在创建与淘汰时触碰）。 */
export const CACHE_DROP_BODIES_PREFIX = "cache:drop-bodies:"

/** 并行读写/删除单条报文键的批次上限。 */
const BODIES_BATCH_SIZE = 8

/** 样本写合并延迟；毫秒。定时器 unref，不阻止进程退出。 */
const SAMPLE_FLUSH_DELAY_MS = 1_000

/** 迁移标记集合上限；长进程里会话数无限增长，只保留最近确认过的。 */
const MAX_TRACKED_MIGRATIONS = 2_000

/** 每个会话待落盘的样本；写盘前读仍以它为准，保证面板看到最新值。 */
interface PendingSampleWrites {
  readonly sessions: Map<string, readonly CacheSample[]>
  timer: ReturnType<typeof setTimeout> | undefined
}

/** 按 storage 实例隔离的待写样本；storage 本身被回收时整块释放。 */
const pendingSampleWrites = new WeakMap<StorageLike, PendingSampleWrites>()

/** 输入：storage；输出：该实例的待写样本容器（按需创建）。 */
function pendingWritesFor(storage: StorageLike): PendingSampleWrites {
  let pending = pendingSampleWrites.get(storage)
  if (pending === undefined) {
    pending = { sessions: new Map<string, readonly CacheSample[]>(), timer: undefined }
    pendingSampleWrites.set(storage, pending)
  }
  return pending
}

/** 输入：storage + 会话；输出：尚未落盘的最新样本；没有时 undefined。 */
function pendingSamples(storage: StorageLike, sessionID: string): readonly CacheSample[] | undefined {
  return pendingSampleWrites.get(storage)?.sessions.get(sessionID)
}

/** 输入：storage + 待写容器；输出：无；预期：已有定时器时不重复排期。 */
function scheduleSampleFlush(storage: StorageLike, pending: PendingSampleWrites): void {
  if (pending.timer !== undefined) return
  pending.timer = setTimeout(() => {
    pending.timer = undefined
    void flushAllCacheHistorySamples(storage)
  }, SAMPLE_FLUSH_DELAY_MS)
  // 后台兜底 flush 不该拖住进程退出；显式 flush 点仍会立即写。
  pending.timer.unref()
}

/** 输入：storage + 会话 + 新样本；输出：无；预期：只更新内存并排一次延迟落盘。 */
function stashSamples(storage: StorageLike, sessionID: string, samples: readonly CacheSample[]): void {
  const pending = pendingWritesFor(storage)
  pending.sessions.set(sessionID, samples)
  scheduleSampleFlush(storage, pending)
}

/**
 * 输入：storage + sessionID。
 * 输出：无。
 * 预期：把该会话内存里的样本与磁盘上的样本合并后落盘；期间新增的样本保留在内存等待下一轮。
 */
export async function flushCacheHistorySamples(storage: StorageLike, sessionID: string): Promise<void> {
  const pending = pendingSampleWrites.get(storage)
  const buffered = pending?.sessions.get(sessionID)
  if (pending === undefined || buffered === undefined) return
  try {
    await withSessionLock(cacheChains, sessionID, async () => {
      if (isSessionDeleted(sessionID)) return
      const disk = parseCacheSamples(await storage.get(cacheSamplesKey(sessionID)))
      // 内存在前：同 messageID 去重时保留内存里的较新记录；磁盘上的旧格式迁移结果不丢。
      const merged = normalizeCacheSamples([...buffered, ...disk])
      await writeSamplesOnly(storage, sessionID, merged)
      if (pending.sessions.get(sessionID) === buffered) pending.sessions.delete(sessionID)
    })
  } catch {
    // best effort：写失败保留内存值，下次 flush 或 idle 再试
  }
}

/** 输入：storage；输出：无；预期：一次落盘该实例所有会话的待写样本。 */
export async function flushAllCacheHistorySamples(storage: StorageLike): Promise<void> {
  const pending = pendingSampleWrites.get(storage)
  if (pending === undefined) return
  if (pending.timer !== undefined) {
    clearTimeout(pending.timer)
    pending.timer = undefined
  }
  const sessionIDs = [...pending.sessions.keys()]
  await Promise.all(sessionIDs.map((sessionID) => flushCacheHistorySamples(storage, sessionID)))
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

/** 输入：storage；输出：该 storage 的旧格式迁移状态。预期：测试与多实例互不串味。 */
function migrationState(storage: StorageLike): {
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

/** 旧 `cache:history` 迁移状态；按 storage 实例隔离，避免测试之间共享。 */
const legacyMigrations = new WeakMap<
  StorageLike,
  { readonly inFlight: Set<string>; readonly checked: Set<string> }
>()

/** 输入：sessionID；输出：该会话的突变元数据列表 key。 */
export function cacheDropsKey(sessionID: string): string {
  return `${CACHE_DROPS_PREFIX}${sessionID}`
}

/** 输入：sessionID；输出：该会话全部突变报文 key 的前缀。 */
export function cacheDropBodiesPrefix(sessionID: string): string {
  return `${CACHE_DROP_BODIES_PREFIX}${sessionID}:`
}

/** 输入：sessionID + messageID；输出：单条突变完整报文 key。 */
export function cacheDropBodiesKey(sessionID: string, messageID: string): string {
  return `${cacheDropBodiesPrefix(sessionID)}${messageID}`
}

/** 输入：报文对；输出：是否同时拿到当前与上一份报文；预期：缺任何一份都不能生成可对比记录。 */
function hasRequestPair(pair: RequestPair | undefined): pair is RequestPair & {
  readonly current: NonNullable<RequestPair["current"]>
  readonly previous: NonNullable<RequestPair["previous"]>
} {
  const current = pair?.current
  const previous = pair?.previous
  return current !== undefined && previous !== undefined
}

/** 输入：两组样本；输出：是否逐条一致。 */
function samplesEqual(left: readonly CacheSample[], right: readonly CacheSample[]): boolean {
  if (left.length !== right.length) return false
  return left.every((sample, index) => {
    const other = right[index]
    if (other === undefined) return false
    return (
      sample.messageID === other.messageID &&
      sample.at === other.at &&
      sample.input === other.input &&
      sample.output === other.output &&
      sample.cached === other.cached &&
      sample.hitRate === other.hitRate
    )
  })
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
async function hydrateDropBodies(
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
async function loadDropMetadata(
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
async function writeSplitDrops(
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
 * 输入：storage + sessionID + 样本列表。
 * 输出：无。
 * 预期：只写轻量的 `cache:samples:<sessionID>`，常规 step 不再读写旧 history 巨型对象。
 */
async function writeSamplesOnly(
  storage: StorageLike,
  sessionID: string,
  samples: readonly CacheSample[],
): Promise<void> {
  if (isSessionDeleted(sessionID)) return
  await storage.set(cacheSamplesKey(sessionID), samples as unknown as Schema.Json)
}

/**
 * 输入：storage + sessionID + 上限。
 * 输出：轻量样本 + 突变元数据（不含完整报文）。
 * 预期：只读 `cache:samples` 与 `cache:drops` 两个键；不触碰旧 history，不补写上下文。
 */
export async function loadCacheHistoryLight(
  storage: StorageLike,
  sessionID: string,
  maxDrops: number = MAX_CACHE_DROPS,
): Promise<CacheHistory> {
  const buffered = pendingSamples(storage, sessionID)
  const [samplesRaw, dropsRaw] = await Promise.all([
    // 有内存待写值时以内存为准，读路径不需要再看旧盘值。
    buffered === undefined ? storage.get(cacheSamplesKey(sessionID)) : Promise.resolve(undefined),
    storage.get(cacheDropsKey(sessionID)),
  ])
  return {
    v: 2,
    samples: buffered ?? parseCacheSamples(samplesRaw),
    drops: parseCacheDrops(dropsRaw, maxDrops),
  }
}

/**
 * 输入：storage + sessionID + messageID。
 * 输出：该条突变记录的完整报文；不存在时 undefined。
 * 预期：优先读独立 body key；旧格式尚未迁移时回退到 history 内联记录。
 */
export async function loadCacheDropBodies(
  storage: StorageLike,
  sessionID: string,
  messageID: string,
): Promise<CacheDropBodies | undefined> {
  const direct = parseCacheDropBodies(await storage.get(cacheDropBodiesKey(sessionID, messageID)))
  if (direct !== undefined) return direct
  const legacy = parseCacheHistory(await storage.get(cacheHistoryKey(sessionID)), MAX_CACHE_DROPS)
  return legacy.drops.find((drop) => drop.messageID === messageID)?.bodies
}

/** 输入：storage + sessionID；输出：该会话的历史（含按需拼回的突变与原文）；缺失或损坏时为空历史。 */
export async function loadCacheHistory(
  storage: StorageLike,
  sessionID: string,
  maxDrops: number = MAX_CACHE_DROPS,
): Promise<CacheHistory> {
  const light = await loadCacheHistoryLight(storage, sessionID, maxDrops)
  if (light.samples.length > 0 || light.drops.length > 0) {
    return {
      v: 2,
      samples: light.samples,
      drops: await hydrateDropBodies(storage, sessionID, light.drops),
    }
  }
  // 兼容旧格式：只有轻量键完全为空时才读旧 history；TUI 走 loadCacheHistoryLight，不受影响。
  const legacy = parseCacheHistory(await storage.get(cacheHistoryKey(sessionID)), maxDrops)
  if (legacy.drops.length > 0) {
    return { v: 2, samples: legacy.samples, drops: await hydrateDropBodies(storage, sessionID, legacy.drops) }
  }
  return legacy
}

/**
 * 输入：storage + sessionID + 已存在的突变元数据。
 * 输出：无。
 * 预期：删掉元数据键与每条记录对应的报文键；用于历史被清空的场景。
 */
async function removeSplitDrops(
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

/**
 * 输入：storage + sessionID + 历史。
 * 输出：无。
 * 预期：samples 与 drops 两条写链并行启动；drops 只补写新增 messageID 的报文，
 *       已有报文原样保留，被淘汰记录的报文键随元数据一起清理；会话已删除（墓碑命中）时直接跳过。
 */
export async function saveCacheHistory(
  storage: StorageLike,
  sessionID: string,
  history: CacheHistory,
): Promise<void> {
  if (isSessionDeleted(sessionID)) return
  // 先读旧元数据：它的 messageID 集合就是「报文已落盘」的判据。
  const existingRaw = await storage.get(cacheDropsKey(sessionID))
  const existingDrops = parseCacheDrops(existingRaw, MAX_CACHE_DROPS)
  const previousIDs = new Set(existingDrops.map((drop) => drop.messageID))
  const writes: Promise<void>[] = [writeSamplesOnly(storage, sessionID, history.samples)]
  if (history.drops.length > 0) {
    writes.push(writeSplitDrops(storage, sessionID, history.drops, previousIDs))
  } else if (existingRaw !== undefined) {
    writes.push(removeSplitDrops(storage, sessionID, existingDrops))
  }
  await Promise.all(writes)
}

/**
 * 输入：storage（可选支持 scan）+ sessionID。
 * 输出：无。
 * 预期：删除该会话的 samples、drops 元数据与全部独立报文 key，不留孤儿数据。
 */
export async function deleteCacheHistoryForSession(
  storage: StorageLike & Partial<ScanStorageLike>,
  sessionID: string,
): Promise<void> {
  // 先丢内存缓冲与迁移标记：删除后任何迟到的 flush 都不该把旧样本写回来。
  forgetCacheHistorySession(storage, sessionID)
  const keys = new Set<string>([
    cacheHistoryKey(sessionID),
    cacheSamplesKey(sessionID),
    cacheDropsKey(sessionID),
  ])
  const rawDrops = await storage.get(cacheDropsKey(sessionID)).catch(() => undefined)
  for (const drop of parseCacheDrops(rawDrops, MAX_CACHE_DROPS)) {
    keys.add(cacheDropBodiesKey(sessionID, drop.messageID))
  }
  if (typeof storage.scan === "function") {
    await forEachScannedEntry(storage, cacheDropBodiesPrefix(sessionID), (entry) => {
      keys.add(entry.key)
    })
  }
  const list = [...keys]
  for (let start = 0; start < list.length; start += BODIES_BATCH_SIZE) {
    await Promise.all(list.slice(start, start + BODIES_BATCH_SIZE).map((key) => storage.remove(key)))
  }
}

/** 一次请求的 usage 与身份；primary 用 assistant messageID，其它请求用 `kind:时间`。 */
export interface CacheUsageInput {
  readonly sampleID: string
  readonly kind: CacheRequestKind
  readonly tokens: StepTokens
  readonly model?: string
}

/**
 * 输入：插件上下文 + sessionID + 一次请求的 usage。
 * 输出：无。
 * 预期：同一会话的缓存历史读改写串行；常规无突变 step 只读写轻量的 samples key（约 1KB），
 *       不触发突变元数据与兆字节请求体的重读重写；发生突变时把原文独立落盘并按 maxRecords 淘汰。
 */
export async function recordCacheHistoryUsage(
  ctx: Plugin.Context,
  sessionID: string,
  input: CacheUsageInput,
): Promise<void> {
  try {
    await withSessionLock(cacheChains, sessionID, async () => {
      if (isSessionDeleted(sessionID)) return
      const settings = await loadServerSettings(ctx)
      const tracker = dropTracker()
      if (!settings.cacheDropsEnabled) tracker.forget(sessionID)
      const maxDrops = Math.min(MAX_CACHE_DROPS, settings.cacheDropsMaxRecords)

      const baseSamples =
        pendingSamples(ctx.storage, sessionID) ??
        parseCacheSamples(await ctx.storage.get(cacheSamplesKey(sessionID)))
      // 上一条样本必须在本轮样本追加前取，否则会拿自己跟自己比。
      const previousSample = baseSamples.at(-1)
      // 同一毫秒内的连续请求也要保持先后顺序，否则样本排序会按 ID 颠倒。
      const at = Math.max(Date.now(), (previousSample?.at ?? 0) + 1)
      const sample = sampleFromTokens(input.sampleID, input.tokens, at)
      const samples = appendCacheSamples(baseSamples, [
        {
          id: sample.messageID,
          type: "assistant",
          time: { created: sample.at },
          tokens: input.tokens,
        },
      ])
      const pair = settings.cacheDropsEnabled ? tracker.consume(sessionID, input.sampleID) : undefined
      // 记录必须同时带当前与上一条的完整报文；缺任何一份都不写这条记录。
      const planned =
        !hasRequestPair(pair) || previousSample === undefined
          ? undefined
          : planCacheDrop({
              previousSample,
              sample,
              pair,
              kind: input.kind,
              threshold: settings.cacheDropsThreshold,
              ...(input.model === undefined ? {} : { model: input.model }),
            })
      let drop: CacheDrop | undefined
      let dropBodies: CacheDropBodies | undefined
      const ignoreAppend = settings.cacheDropsIgnoreAppend && planned?.cause === "append"
      if (planned !== undefined && !ignoreAppend && hasRequestPair(pair)) {
        const bodies: CacheDropBodies = {
          ...(pair.current.body.length > 0 ? { body: pair.current.body } : {}),
          ...(pair.previous.body.length > 0 ? { previousBody: pair.previous.body } : {}),
        }
        if (bodies.body !== undefined && bodies.previousBody !== undefined) {
          drop = planned
          dropBodies = bodies
        }
      }

      const samplesChanged = !samplesEqual(baseSamples, samples)

      if (drop !== undefined && dropBodies !== undefined) {
        const existingDrops = await loadDropMetadata(ctx.storage, sessionID, maxDrops, [])
        const previousIDs = new Set(existingDrops.map((item) => item.messageID))
        const nextDrops = appendCacheDrop(existingDrops, drop, maxDrops)
        const dropsChanged = !cacheDropsEqual(existingDrops, nextDrops)
        if (dropsChanged) {
          const bodiesMap = new Map<string, CacheDropBodies>([[drop.messageID, dropBodies]])
          await writeSplitDrops(ctx.storage, sessionID, nextDrops, previousIDs, bodiesMap)
        }
        if (samplesChanged) {
          stashSamples(ctx.storage, sessionID, samples)
        }
        scheduleLegacyMigration(ctx.storage, sessionID, maxDrops)
        return
      }

      if (samplesChanged) {
        stashSamples(ctx.storage, sessionID, samples)
      }
      // 旧 history 的拆分放到后台，热路径不读 300MB 级对象。
      scheduleLegacyMigration(ctx.storage, sessionID, maxDrops)
    })
  } catch {
    // best effort：历史缺失不影响主流程
  }
}

/**
 * 输入：插件上下文 + sessionID + 单 step 的 assistant usage。
 * 输出：无。
 * 预期：tool loop 的后续 step 不触发 context/usage.updated 的完整读取，
 *       用 `session.step.ended` 事件里的 tokens 直接落一条主请求样本。
 */
export async function recordCacheHistoryStep(
  ctx: Plugin.Context,
  sessionID: string,
  input: { readonly messageID: string; readonly tokens: StepTokens },
): Promise<void> {
  await recordCacheHistoryUsage(ctx, sessionID, {
    sampleID: input.messageID,
    kind: "primary",
    tokens: input.tokens,
  })
}

/**
 * 输入：插件上下文 + sessionID。
 * 输出：无；预期：把当前上下文里未记录过的 assistant usage 追加进该会话的历史。
 *       只读写轻量的 samples key，不触碰突变记录；失败不影响压缩与主流程。
 */
export async function recordCacheHistory(ctx: Plugin.Context, sessionID: string): Promise<void> {
  try {
    await withSessionLock(cacheChains, sessionID, async () => {
      if (isSessionDeleted(sessionID)) return
      const messages = await ctx.session.context({ sessionID })
      const baseSamples =
        pendingSamples(ctx.storage, sessionID) ??
        parseCacheSamples(await ctx.storage.get(cacheSamplesKey(sessionID)))
      const samples = appendCacheSamples(baseSamples, messages)
      if (!samplesEqual(baseSamples, samples)) {
        stashSamples(ctx.storage, sessionID, samples)
      }
      scheduleLegacyMigration(ctx.storage, sessionID, MAX_CACHE_DROPS)
    })
  } catch {
    // best effort：历史缺失不影响主界面
  }
}

/** 输入：两组突变记录 + 上限；输出：按 messageID 去重、按时间升序的合并结果。 */
function mergeCacheDrops(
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
  })
  await storage.remove(cacheHistoryKey(sessionID))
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
