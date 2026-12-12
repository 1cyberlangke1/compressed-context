/**
 * 输入：无（桶文件，只转发）。
 * 输出：缓存历史的全部公开符号与类型，与拆分前 `cache-history.ts` 的导出面完全一致。
 * 预期：既有调用方与测试 import 本文件即可，不感知内部模块拆分。
 * 实现分布：keys（键前缀）/state（串行链与内存状态）/samples（样本缓冲与落盘）/
 * drops（突变报文拆分读写）/io（历史读写与删除）/migration（旧格式迁移）/record（usage 记录）。
 */
export {
  CACHE_DROP_BODIES_PREFIX,
  CACHE_DROPS_PREFIX,
  cacheDropBodiesKey,
  cacheDropBodiesPrefix,
  cacheDropsKey,
} from "./cache-history-keys.ts"
export { flushAllCacheHistorySamples, flushCacheHistorySamples } from "./cache-history-samples.ts"
export { forgetCacheHistorySession } from "./cache-history-state.ts"
export {
  deleteCacheHistoryForSession,
  loadCacheDropBodies,
  loadCacheHistory,
  loadCacheHistoryLight,
  saveCacheHistory,
} from "./cache-history-io.ts"
export { migrateLegacyCacheHistory, scheduleLegacyMigration } from "./cache-history-migration.ts"
export {
  recordCacheHistory,
  recordCacheHistoryStep,
  recordCacheHistoryUsage,
  type CacheUsageInput,
} from "./cache-history-record.ts"
