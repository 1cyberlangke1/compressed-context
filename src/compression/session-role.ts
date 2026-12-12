import type { Plugin } from "@opencode/plugin"

/** 单实例缓存上限；超出按 LRU 淘汰最老会话，避免长跑进程无界增长。 */
const MAX_ROLE_CACHE = 512

/** 按 Plugin.Context 隔离的子代理角色缓存；测试与多实例互不串味，会话 parentID 生命周期内不可变。 */
const roleCaches = new WeakMap<object, Map<string, boolean>>()

/** 输入：插件上下文；输出：该上下文对应的有界角色缓存。 */
function cacheOf(ctx: Plugin.Context): Map<string, boolean> {
  let cache = roleCaches.get(ctx)
  if (cache === undefined) {
    cache = new Map<string, boolean>()
    roleCaches.set(ctx, cache)
  }
  return cache
}

/**
 * 输入：插件上下文 + 会话 ID。
 * 输出：该会话是否是子代理会话。
 * 预期：子代理会话有 parentID；查询失败按“是子代理”处理（fail-closed）且不缓存，
 *       仅在明确读到会话时缓存结果，避免每个模型请求都重复打 session.get。
 */
export async function isSubagentSession(ctx: Plugin.Context, sessionID: string): Promise<boolean> {
  const cache = cacheOf(ctx)
  const hit = cache.get(sessionID)
  if (hit !== undefined) {
    cache.delete(sessionID)
    cache.set(sessionID, hit)
    return hit
  }
  const session = await ctx.session.get({ sessionID }).catch(() => undefined)
  if (session === undefined) return true
  const parentID = session.parentID
  const subagent = typeof parentID === "string" && parentID.length > 0
  cache.set(sessionID, subagent)
  while (cache.size > MAX_ROLE_CACHE) {
    const oldest = cache.keys().next()
    if (oldest.done === true) break
    cache.delete(oldest.value)
  }
  return subagent
}

/** 输入：插件上下文 + 会话 ID；输出：无；预期：会话删除时释放角色缓存。 */
export function forgetSessionRole(ctx: Plugin.Context, sessionID: string): void {
  roleCaches.get(ctx)?.delete(sessionID)
}

/**
 * 输入：请求的工具表 + 要隐藏的工具名。
 * 输出：无；预期：直接删除键，模型下一次请求就看不到这些工具。
 */
export function hideTools(
  tools: Record<string, unknown>,
  names: readonly string[],
): void {
  for (const name of names) Reflect.deleteProperty(tools, name)
}
