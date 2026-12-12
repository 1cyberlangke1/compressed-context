/** 突变元数据列表键前缀（不含大报文 bodies，仅在发生突变时读写）。 */
export const CACHE_DROPS_PREFIX = "cache:drops:"

/** 单条突变完整报文键前缀（按 messageID 独立落盘，只在创建与淘汰时触碰）。 */
export const CACHE_DROP_BODIES_PREFIX = "cache:drop-bodies:"

/** 并行读写/删除单条报文键的批次上限。 */
export const BODIES_BATCH_SIZE = 8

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
