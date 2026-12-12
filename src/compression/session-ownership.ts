import type { Plugin } from "@opencode/plugin"

import { getBounded, setBounded } from "../shared/bounded.ts"
import { sameLocation } from "../shared/location.ts"

/**
 * 单实例会话快照缓存。
 *
 * 输入：ctx.session.get 返回的会话对象。
 * 输出：带 TTL 的快照 / 归属判断。
 * 预期：同一 location 的 context 钩子、RPC 与事件共享最近一次查询结果，
 *       避免每个请求都重复访问宿主；session.moved / session.deleted / 换模型时主动失效。
 */

/** 单个实例最多缓存多少个会话；防止长跑进程内存无界增长。 */
const MAX_SESSION_SNAPSHOTS = 256

/** 每份缓存条目的时间戳与快照。 */
interface Entry {
  readonly at: number
  readonly session: HostSession
}

/** 宿主 session.get 的返回类型。 */
type HostSession = Awaited<ReturnType<Plugin.Context["session"]["get"]>>

/** 按 Plugin.Context 隔离；测试与多实例互不串味。 */
const caches = new WeakMap<object, Map<string, Entry>>()

/** 输入：插件上下文；输出：该实例的有界会话缓存。 */
function cacheOf(ctx: Plugin.Context): Map<string, Entry> {
  let cache = caches.get(ctx)
  if (cache === undefined) {
    cache = new Map<string, Entry>()
    caches.set(ctx, cache)
  }
  return cache
}

/**
 * 输入：插件上下文 + sessionID + 快照。
 * 输出：无。
 * 预期：写入并刷新 LRU；主请求、metadata 写入与事件对账都走同一份快照。
 */
export function rememberSessionSnapshot(
  ctx: Plugin.Context,
  sessionID: string,
  session: HostSession,
): void {
  setBounded(cacheOf(ctx), sessionID, { at: Date.now(), session }, MAX_SESSION_SNAPSHOTS)
}

/** 输入：插件上下文 + sessionID；输出：不过期的内存快照（没有时 undefined）。 */
export function peekSessionSnapshot(ctx: Plugin.Context, sessionID: string): HostSession | undefined {
  return getBounded(cacheOf(ctx), sessionID)?.session
}

/**
 * 输入：插件上下文 + sessionID + 允许的最大年龄（毫秒）。
 * 输出：足够新的会话快照；查询失败或超过年龄且重新查询失败时 undefined。
 * 预期：新鲜命中零 RPC；过期时重新查询并写回，供 statsGet 这类高频只读路径复用。
 */
export async function readSessionSnapshot(
  ctx: Plugin.Context,
  sessionID: string,
  maxAgeMs: number,
): Promise<HostSession | undefined> {
  const hit = getBounded(cacheOf(ctx), sessionID)
  if (hit !== undefined && Date.now() - hit.at <= maxAgeMs) return hit.session
  const session = await ctx.session.get({ sessionID }).catch(() => undefined)
  if (session === undefined) {
    cacheOf(ctx).delete(sessionID)
    return undefined
  }
  rememberSessionSnapshot(ctx, sessionID, session)
  return session
}

/**
 * 输入：插件上下文 + sessionID。
 * 输出：会话是否属于本实例 location。
 * 预期：已缓存快照（无论多旧，移动/删除事件会失效）直接比较；未缓存时才查询宿主。
 *       查询不到或 location 不同一律 false——宁可漏记，也不能跨 location 重复记账。
 */
export async function ownedSession(ctx: Plugin.Context, sessionID: string): Promise<boolean> {
  const hit = getBounded(cacheOf(ctx), sessionID)
  if (hit !== undefined) return sameLocation(hit.session.location, ctx.location)
  const session = await ctx.session.get({ sessionID }).catch(() => undefined)
  if (session === undefined) return false
  rememberSessionSnapshot(ctx, sessionID, session)
  return sameLocation(session.location, ctx.location)
}

/** 输入：插件上下文 + sessionID；输出：无；预期：移动、删除或换模型后丢掉旧快照。 */
export function forgetSessionSnapshot(ctx: Plugin.Context, sessionID: string): void {
  cacheOf(ctx).delete(sessionID)
}
