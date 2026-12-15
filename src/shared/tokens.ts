/**
 * 上下文分类 token 估算（13 桶线性模型）。
 *
 * 输入：`context` 钩子里的 system / tools / messages 原始结构。
 * 输出：各类别的 token 估算值。
 * 预期：一次左到右扫描把字符分进 13 个桶，再按 `Σ 计数 × 系数` 折算；
 *       默认系数是离线拟合的固定规则，服务端再用真实 usage 锚定总量并缩放分类占比。
 *       本文件仅作 barrel：实现分在 `tokens-types.ts`（结构类型）、
 *       `tokens-buckets.ts`（桶定义与扫描）、`tokens-pricing.ts`（缓存与定价）、
 *       `tokens-context.ts`（上下文分类扫描），公开符号全量从此处再导出。
 */
export type {
  ContentPartLike,
  FileAttachmentLike,
  MessageLike,
  SystemPartLike,
  TokenCategories,
  ToolDefinitionLike,
} from "./tokens-types.ts"
export {
  BUCKET_NAMES,
  DEFAULT_BUCKET_COEFS,
  accumulateBuckets,
  bucketBand,
  emptyBuckets,
  type BucketCoefs,
  type BucketCounts,
  type BucketName,
} from "./tokens-buckets.ts"
export {
  bucketize,
  clearTokenCaches,
  countText,
  priceBuckets,
  priceText,
  tokenBucketCacheStats,
} from "./tokens-pricing.ts"
export {
  addAppendedText,
  contentCategories,
  estimateBuckets,
  estimateCategories,
  estimateContext,
  estimateHardCeiling,
  formatCategoryBreakdown,
  totalCategories,
} from "./tokens-context.ts"
export {
  hardCeilingFromBytes,
  MESSAGE_OVERHEAD_TOKENS,
  TOOL_OVERHEAD_TOKENS,
  utf8ByteLength,
} from "./tokens-ceiling.ts"
