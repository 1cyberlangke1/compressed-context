/**
 * 上下文分类 token 估算（按类别汇总公开 API）。
 *
 * 输入：`collectBuckets` 的分类累加结果 + 每模型系数。
 * 输出：各类别的 token 估算与整段桶计数。
 * 预期：等价于分别调用 `estimateCategories` 与 `estimateBuckets`，但只遍历一次上下文；
 *       内部扫描收集在 `tokens-collect.ts`。
 */
import { formatTokens } from "./format.ts"
import { BUCKET_NAMES, DEFAULT_BUCKET_COEFS, emptyBuckets, type BucketCoefs, type BucketCounts } from "./tokens-buckets.ts"
import type { MessageLike, SystemPartLike, TokenCategories, ToolDefinitionLike } from "./tokens-types.ts"
import { accTokens, collectBuckets } from "./tokens-collect.ts"
import { bucketize, priceBuckets } from "./tokens-pricing.ts"

/**
 * 输入：system 片段、工具定义表、消息列表、可选系数。
 * 输出：同一次扫描得到的分类 token 估算与总桶计数。
 * 预期：等价于分别调用 `estimateCategories` 与 `estimateBuckets`，但只遍历一次上下文。
 */
export function estimateContext(
  input: {
    readonly system: readonly SystemPartLike[]
    readonly tools: Readonly<Record<string, ToolDefinitionLike>>
    readonly messages: readonly MessageLike[]
  },
  coefs: BucketCoefs = DEFAULT_BUCKET_COEFS,
): { readonly categories: TokenCategories; readonly buckets: BucketCounts } {
  const collected = collectBuckets(input)
  const categories: TokenCategories = {
    system: accTokens(collected.system, coefs),
    tools: accTokens(collected.tools, coefs),
    tool: accTokens(collected.tool, coefs),
    text: accTokens(collected.text, coefs),
    recent: accTokens(collected.recent, coefs),
    summaries: accTokens(collected.summaries, coefs),
    media: accTokens(collected.media, coefs),
  }
  const buckets = emptyBuckets()
  for (const acc of [
    collected.system,
    collected.tools,
    collected.tool,
    collected.text,
    collected.recent,
    collected.summaries,
    collected.media,
  ]) {
    for (const name of BUCKET_NAMES) buckets[name] += acc.buckets[name]
  }
  return { categories, buckets }
}

/**
 * 输入：system 片段、工具定义表、消息列表、可选系数。
 * 输出：按类别汇总的 token 估算。
 * 预期：系数来自模型校准；缺省时等于离线先验。
 */
export function estimateCategories(
  input: {
    readonly system: readonly SystemPartLike[]
    readonly tools: Readonly<Record<string, ToolDefinitionLike>>
    readonly messages: readonly MessageLike[]
  },
  coefs: BucketCoefs = DEFAULT_BUCKET_COEFS,
): TokenCategories {
  const categories = collectBuckets(input)
  return {
    system: accTokens(categories.system, coefs),
    tools: accTokens(categories.tools, coefs),
    tool: accTokens(categories.tool, coefs),
    text: accTokens(categories.text, coefs),
    recent: accTokens(categories.recent, coefs),
    summaries: accTokens(categories.summaries, coefs),
    media: accTokens(categories.media, coefs),
  }
}

/**
 * 输入：system 片段、工具定义表、消息列表。
 * 输出：整段提示词的桶计数（不含媒体）。
 * 预期：供校准模块把「真实 prompt token ÷ 桶计数」作为观测样本。
 */
export function estimateBuckets(input: {
  readonly system: readonly SystemPartLike[]
  readonly tools: Readonly<Record<string, ToolDefinitionLike>>
  readonly messages: readonly MessageLike[]
}): BucketCounts {
  const categories = collectBuckets(input)
  const total = emptyBuckets()
  for (const acc of [
    categories.system,
    categories.tools,
    categories.tool,
    categories.text,
    categories.recent,
    categories.summaries,
    categories.media,
  ]) {
    for (const name of BUCKET_NAMES) total[name] += acc.buckets[name]
  }
  return total
}

/**
 * 输入：已有测量结果 + 追加的一段纯文本 + 系数。
 * 输出：增量更新后的分类与桶计数。
 * 预期：只扫描新增文本，等价于把这段文本作为一条普通 user 消息重新全量估算；
 *       用于 context 钩子追加提醒后避免整段上下文二次扫描。
 */
export function addAppendedText(
  measured: { readonly categories: TokenCategories; readonly buckets: BucketCounts },
  text: string,
  coefs: BucketCoefs = DEFAULT_BUCKET_COEFS,
): { readonly categories: TokenCategories; readonly buckets: BucketCounts } {
  const appended = bucketize(text)
  const tokens = priceBuckets(appended, coefs)
  const buckets = { ...measured.buckets }
  for (const name of BUCKET_NAMES) buckets[name] += appended[name]
  return {
    categories: { ...measured.categories, text: measured.categories.text + tokens },
    buckets,
  }
}

/**
 * 输入：分类估算。
 * 输出：真正会随对话推进增长、也是压缩要折叠的内容 token：工具定义 + 工具结果 + 文本 + 媒体。
 * 预期：提醒只该看这部分；系统提示词、已有摘要块、最近保留区都不算「新长出来的内容」。
 */
export function contentCategories(categories: TokenCategories): number {
  return categories.tools + categories.tool + categories.text + categories.media
}

/**
 * 输入：分类估算。
 * 输出：一行构成摘要，如 `12.0k system | 5.3k tools | 45.2k tool | 15.1k text | 38.0k summaries`。
 * 预期：只列出非零类别，媒体非零时插在文本之后；全为 0 时返回空串。
 */
export function formatCategoryBreakdown(categories: TokenCategories): string {
  const parts: string[] = []
  const push = (label: string, value: number): void => {
    if (value > 0) parts.push(`${formatTokens(value)} ${label}`)
  }
  push("system", categories.system)
  push("tools", categories.tools)
  push("tool", categories.tool)
  push("text", categories.text)
  push("media", categories.media)
  push("summaries", categories.summaries)
  return parts.join(" | ")
}

/** 输入：分类估算；输出：各类之和。 */
export function totalCategories(categories: TokenCategories): number {
  return (
    categories.system +
    categories.tools +
    categories.tool +
    categories.text +
    categories.recent +
    categories.summaries +
    categories.media
  )
}
