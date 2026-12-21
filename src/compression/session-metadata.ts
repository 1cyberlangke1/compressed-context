import type { Plugin } from "@opencode/plugin"

import { rememberSessionSnapshot } from "./session-ownership.ts"
import { sessionChains, withSessionLock } from "./session-lock.ts"

/** 宿主 session.metadata 的类型；写入是整体替换，读改写必须先合并。 */
type SessionMetadata = Awaited<ReturnType<Plugin.Context["session"]["get"]>>["metadata"]

/** 进程级会话 metadata 锁表；插件按 location 各加载一份，写入的却是同一条会话记录。 */
const CHAINS_KEY = Symbol.for("compressed-context.session-metadata")

/** 输入：两个 metadata 对象；输出：浅层键值是否完全一致（避免无变化的整体替换写盘）。 */
function metadataEqual(a: SessionMetadata, b: SessionMetadata): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.is(a[key], b[key])) return false
  }
  return true
}

/**
 * 输入：插件上下文 + sessionID + 合并函数。
 * 输出：无。
 * 预期：同一会话的 metadata 读改写串行执行。
 *       宿主 metadata 是整体替换语义，多个分支（统计、终止原因）并发时
 *       直接 get→update 会互相覆盖，这里用进程级锁把它们排成队列。
 *       合并结果与原 metadata 相同（引用相等或浅层相等）时跳过宿主写盘。
 */
export async function updateSessionMetadata(
  ctx: Plugin.Context,
  sessionID: string,
  merge: (current: SessionMetadata) => SessionMetadata,
): Promise<void> {
  await withSessionLock(sessionChains(CHAINS_KEY), sessionID, async () => {
    const session = await ctx.session.get({ sessionID })
    const metadata = merge(session.metadata)
    if (metadataEqual(session.metadata, metadata)) return
    await ctx.session.update({ sessionID, metadata })
    // metadata 是插件自己写的热数据：写穿快照，statsGet 不必为一个已知值再查宿主。
    if (metadata !== undefined) rememberSessionSnapshot(ctx, sessionID, { ...session, metadata })
  })
}
