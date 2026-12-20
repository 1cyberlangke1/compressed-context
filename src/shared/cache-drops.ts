/**
 * 缓存突变的跨进程载体与纯逻辑（入口）。
 *
 * 服务端在 `http.request` 抓下发给上游的原始请求体，在该请求的 usage 已知后
 * 与上一条样本比较：命中率跌幅达到阈值时，记录断点所在段、段内偏移、两侧原文、
 * 请求结构轮廓与断点段的原始文本。
 *
 * 输入：无（仅转发各兄弟模块的公共符号）。
 * 输出：记录类型与常量（`cache-drops-types`）、文本码点工具的内部实现
 *       （`cache-drops-text`）、报文结构提取（`cache-drops-json`）、
 *       两报文差异对比（`cache-drops-diff`）与记录解析归并
 *       （`cache-drops-parse`）的全部既有公共符号。
 * 预期：调用方只依赖本入口，拆分不改变任何符号形状与行为。
 */

export type {
  CacheDrop,
  CacheDropBodies,
  CacheDropBreak,
  CacheDropNode,
  CacheDropSegment,
  CacheRequestKind,
} from "./cache-drops-types.ts"
export {
  outlineAndTreeFromBody,
  requestPreview,
  segmentTextOf,
  treeFromBody,
  valueAtPath,
} from "./cache-drops-json.ts"
export { diffRequests, type RequestDiff } from "./cache-drops-diff.ts"
export {
  appendCacheDrop,
  cacheDropsEqual,
  dropPercent,
  parseCacheDropBodies,
  parseCacheDrops,
} from "./cache-drops-parse.ts"
