import type { Plugin } from "@opencode/plugin"

import {
  appendCacheSamples,
  cacheSamplesKey,
  MAX_CACHE_DROPS,
  parseCacheSamples,
  sampleFromTokens,
  samplesEqual,
  type StepTokens,
} from "../shared/cache.ts"
import {
  appendCacheDrop,
  cacheDropsEqual,
  type CacheDrop,
  type CacheDropBodies,
  type CacheRequestKind,
} from "../shared/cache-drops.ts"
import { dropTracker, planCacheDrop } from "./cache-drops.ts"
import { hasRequestPair, loadDropMetadata, writeSplitDrops } from "./cache-history-drops.ts"
import { scheduleLegacyMigration } from "./cache-history-migration.ts"
import { pendingSamples, stashSamples } from "./cache-history-samples.ts"
import { cacheChains } from "./cache-history-state.ts"
import { isSessionDeleted } from "./deleted-sessions.ts"
import { withSessionLock } from "./session-lock.ts"
import { loadServerSettings } from "./settings.ts"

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
