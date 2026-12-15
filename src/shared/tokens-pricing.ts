/**
 * 文本桶缓存与 token 定价。
 *
 * 输入：文本、桶计数与每模型系数。
 * 输出：桶计数（带 LRU 缓存）与线性 token 估算。
 * 预期：缓存命中与冷扫描逐桶严格一致；对外估算一律向上取整，不低于原始线性值。
 */
import { getBounded } from "./bounded.ts"
import {
  BUCKET_NAMES,
  DEFAULT_BUCKET_COEFS,
  accumulateBuckets,
  emptyBuckets,
  type BucketCoefs,
  type BucketCounts,
} from "./tokens-buckets.ts"

/** 文本桶缓存最多驻留的条目数。 */
const TEXT_CACHE_MAX_ENTRIES = 1_024

/** 文本桶缓存所有键加起来的字符预算；超过后按 LRU 淘汰。 */
const TEXT_CACHE_MAX_CHARS = 4_500_000

/** 一条文本桶缓存：桶计数 + 该文本的字符数（用于字符预算记账）。 */
interface TextBucketCacheEntry {
  readonly counts: BucketCounts
  readonly chars: number
}

/** 原文 -> 桶计数；Map 的插入顺序即 LRU 顺序。 */
const textBucketCache = new Map<string, TextBucketCacheEntry>()

/** 缓存计数器；`chars` 是当前驻留键的字符数总和。 */
const textBucketStats = { hits: 0, misses: 0, chars: 0 }

/**
 * 输入：无。
 * 输出：无。
 * 预期：清空文本桶缓存与统计；用于测试隔离，也供长进程显式释放内存。
 */
export function clearTokenCaches(): void {
  textBucketCache.clear()
  textBucketStats.hits = 0
  textBucketStats.misses = 0
  textBucketStats.chars = 0
  priceMemo = undefined
}

/**
 * 输入：无。
 * 输出：缓存命中/未命中、驻留条目数与字符数。
 * 预期：`entries` 与 `chars` 是当前驻留量，不随历史调用单调增长。
 */
export function tokenBucketCacheStats(): {
  readonly hits: number
  readonly misses: number
  readonly entries: number
  readonly chars: number
} {
  return {
    hits: textBucketStats.hits,
    misses: textBucketStats.misses,
    entries: textBucketCache.size,
    chars: textBucketStats.chars,
  }
}

/**
 * 输入：文本 + 已算好的桶计数。
 * 输出：无。
 * 预期：写入缓存并按「条目数 + 字符预算」双重淘汰最旧条目；
 *       超过整个字符预算的单条文本不驻留，避免一次巨型报文清空缓存。
 */
function cacheBuckets(text: string, counts: BucketCounts): void {
  const chars = text.length
  if (chars === 0 || chars > TEXT_CACHE_MAX_CHARS) return
  const previous = textBucketCache.get(text)
  if (previous !== undefined) {
    textBucketStats.chars -= previous.chars
    textBucketCache.delete(text)
  }
  textBucketCache.set(text, { counts, chars })
  textBucketStats.chars += chars
  while (textBucketCache.size > TEXT_CACHE_MAX_ENTRIES || textBucketStats.chars > TEXT_CACHE_MAX_CHARS) {
    const oldest = textBucketCache.keys().next().value
    if (oldest === undefined) break
    const entry = textBucketCache.get(oldest)
    textBucketCache.delete(oldest)
    if (entry !== undefined) textBucketStats.chars -= entry.chars
  }
}

/**
 * 输入：文本。
 * 输出：桶计数；命中时返回缓存里的只读计数。
 * 预期：与 `accumulateBuckets` 冷扫描逐桶严格一致；命中刷新 LRU 顺序。
 */
export function bucketize(text: string): BucketCounts {
  const cached = getBounded(textBucketCache, text)
  if (cached !== undefined) {
    textBucketStats.hits += 1
    return cached.counts
  }
  textBucketStats.misses += 1
  const counts = emptyBuckets()
  accumulateBuckets(text, counts)
  cacheBuckets(text, counts)
  return counts
}

/**
 * 定价结果单份备忘：`bucketize` 返回的计数对象是缓存的只读引用，同一引用 + 同一系数对象重复定价直接命中。
 * 预期：计数与系数都按只读约定使用；`clearTokenCaches` 一并清空。
 */
let priceMemo:
  | { readonly counts: BucketCounts; readonly coefs: BucketCoefs; readonly value: number }
  | undefined

/**
 * 输入：桶计数 + 系数。
 * 输出：原始线性 token 估算，向上取整。
 * 预期：所有文本估算统一使用这个不带安全余量的值；总量锚定在服务端用真实 usage。
 */
export function priceBuckets(counts: BucketCounts, coefs: BucketCoefs = DEFAULT_BUCKET_COEFS): number {
  if (priceMemo?.counts === counts && priceMemo.coefs === coefs) return priceMemo.value
  let total = 0
  for (const name of BUCKET_NAMES) {
    total += counts[name] * coefs[name]
  }
  const value = total <= 0 ? 0 : Math.ceil(total)
  priceMemo = { counts, coefs, value }
  return value
}

/** 输入：文本 + 系数；输出：token 估算；预期：所有取整只向上，绝不低于原始线性值。 */
export function priceText(text: string, coefs: BucketCoefs = DEFAULT_BUCKET_COEFS): number {
  return priceBuckets(bucketize(text), coefs)
}

/**
 * 输入：文本。
 * 输出：固定默认系数下的 token 估算。
 * 预期：块字符上限、摘要校验这类「字符口径」的地方继续用它，不受真实 usage 锚定影响。
 */
export function countText(text: string): number {
  const n = text.length
  if (n === 0) return 0
  let cjk = 0
  for (let i = 0; i < n; i += 1) {
    const c = text.charCodeAt(i)
    if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3040 && c <= 0x30ff) || (c >= 0xac00 && c <= 0xd7af)) {
      cjk += 1
    }
  }
  return cjk + Math.ceil((n - cjk) / 4)
}
