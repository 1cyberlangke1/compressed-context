import type { Plugin } from "@opencode/plugin"

import { sameLocation } from "../../shared/location.ts"
import { forEachScannedEntry } from "../../shared/scan.ts"
import { clearActiveSummary } from "../active-summary-cache.ts"
import { deleteCacheHistoryForSession, forgetCacheHistorySession } from "../cache-history.ts"
import { deleteSessionTempFiles } from "../decompress.ts"
import { markSessionDeleted } from "../deleted-sessions.ts"
import { forgetSessionSnapshot } from "../session-ownership.ts"
import {
  effectiveWindowKey,
  effectiveWindowModelKey,
  resolvedWindowKey,
} from "../settings.ts"
import { deleteTranscriptsForSession } from "../transcript-store.ts"
import { isCompactionInFlight } from "../inflight.ts"
import { forgetStateCache, STATE_PREFIX, stateKey } from "../state.ts"
import { stateStore } from "../state-store.ts"
import { clearWindowWriteCache } from "../window-limit.ts"
import { reconcile } from "./compaction.ts"

/**
 * 输入：插件上下文 + sessionID。
 * 输出：无。
 * 预期：先打墓碑阻止迟到写入，再删 state、cache history、transcript、
 *       该会话的窗口解析缓存（原生 / 生效 / 生效模型）与临时文件。
 */
export async function forgetSession(ctx: Plugin.Context, sessionID: string): Promise<void> {
  markSessionDeleted(sessionID)
  // 进程内快照与缓冲必须先失效，避免删除后仍从内存读到旧 state / 缓存历史。
  forgetStateCache(ctx.storage, sessionID)
  forgetSessionSnapshot(ctx, sessionID)
  forgetCacheHistorySession(ctx.storage, sessionID)
  clearActiveSummary(sessionID)
  clearWindowWriteCache(ctx.storage, sessionID)
  await deleteSessionTempFiles(sessionID)
  try {
    await Promise.all([
      ctx.storage.remove(stateKey(sessionID)),
      deleteCacheHistoryForSession(ctx.storage, sessionID),
      ctx.storage.remove(resolvedWindowKey(sessionID)),
      ctx.storage.remove(effectiveWindowKey(sessionID)),
      ctx.storage.remove(effectiveWindowModelKey(sessionID)),
      deleteTranscriptsForSession(ctx.storage, sessionID),
    ])
  } catch {
    // best effort：删不掉也不影响当前进程
  }
}

/**
 * 输入：任意错误。
 * 输出：是否明确的“会话不存在”。
 * 预期：只认结构化标记（TaggedError `_tag` 或 HTTP 404），
 *       不再用错误文案正则——文案里带 "not found" 的瞬时错误会误删会话数据。
 */
function isSessionMissing(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const record = error as Record<string, unknown>
  if (record["_tag"] === "Session.NotFoundError") return true
  const status = record["status"] ?? record["statusCode"] ?? record["code"]
  return status === 404 || status === "404" || status === "not_found"
}

/**
 * 输入：服务端上下文 + 每个 state 条目的处理函数。
 * 输出：无。
 * 预期：按 100 条一页顺序遍历所有 state key；空 sessionID 跳过，处理函数串行 await。
 */
async function forEachStateEntry(
  ctx: Plugin.Context,
  visit: (sessionID: string) => Promise<void>,
): Promise<void> {
  await forEachScannedEntry(ctx.storage, STATE_PREFIX, async (entry) => {
    const sessionID = entry.key.slice(STATE_PREFIX.length)
    if (sessionID.length === 0) return
    await visit(sessionID)
  })
}

/**
 * 输入：服务端上下文。
 * 输出：无。
 * 预期：启动时只清理“明确不存在”会话的孤儿 state；瞬时错误不删数据。
 */
async function cleanupOrphanStates(ctx: Plugin.Context): Promise<void> {
  await forEachStateEntry(ctx, async (sessionID) => {
    try {
      await ctx.session.get({ sessionID })
    } catch (error) {
      if (isSessionMissing(error)) await forgetSession(ctx, sessionID)
    }
  })
}

/**
 * 输入：服务端上下文。
 * 输出：无。
 * 预期：启动时清理孤儿，并只对账「属于本实例 location」的 pending；
 *       storage 按插件全局共享，查询不到或查询失败一律跳过，宁可少记不可重复。
 */
export async function reconcileAll(ctx: Plugin.Context): Promise<void> {
  try {
    await cleanupOrphanStates(ctx)
    await forEachStateEntry(ctx, async (sessionID) => {
      // 压缩钩子自己会写 state；启动对账跳过它，避免把正在生成的 pending 丢掉。
      if (isCompactionInFlight(sessionID)) return
      // 对账会改写 pending；必须确认会话属于本实例，否则会替别的 location 丢掉 pending。
      const session = await ctx.session.get({ sessionID }).catch(() => undefined)
      if (!sameLocation(session?.location, ctx.location)) return
      await stateStore(ctx.storage).transact(sessionID, async (state) => {
        // 拿到锁后再确认一次：压缩钩子可能刚好在这两步之间启动。
        if (isCompactionInFlight(sessionID)) return { result: undefined }
        if (!state.pending) return { result: undefined }
        return { next: await reconcile(ctx, sessionID, state), result: undefined }
      })
    })
  } catch {
    // best effort
  }
}
