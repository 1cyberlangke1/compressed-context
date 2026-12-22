/**
 * 跨语言 + 代码感知分词器、1-bit/int8 量化打分与覆盖率门控零掉点混合融合。
 *
 * 设计依据（基于 CoSQA 20.6k 代码 + MLQA 中→英/中→中 实测）：
 *   1. CJK 字符输出 unigram + bigram，避免 SQLite FTS5 trigram 在 2 字中文（如「缓存」）下失灵退化为无排序 LIKE；
 *   2. 代码标识符保留原始小写并拆分 camelCase / snake_case 子词，提升自然语言查代码召回；
 *   3. 1-bit（32 B/条）XOR + popcount 做大范围粗排，int8（256 B/条）点积做 Top-K 精排，兼顾极速与零掉点；
 *   4. 覆盖率门控混合融合（Coverage-Gated Hybrid）：BM25 命中覆盖率高时锚定 BM25 防止向量拖后腿，
 *      覆盖率低（如跨语言）时自动平滑交给多语言向量，保证三类场景均不低于纯 BM25。
 */

const WORD_OR_CJK_RE = /[A-Za-z0-9_]+|[\u4e00-\u9fff\u3400-\u4dbf]+/g
const FIRST_CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/
const CAMEL_BOUNDARY_RE = /([a-z0-9])([A-Z])/g

/** 单条消息用于 FTS 分词索引的最大前缀与词项数上限（不影响原文 content_json 无损存储）。 */
const MAX_INDEXED_CHARS = 262_144
const MAX_INDEXED_TOKENS = 4_096
const MAX_CAMEL_SPLIT_LEN = 128

/** 输入：任意文本；输出：代码与多语言感知的归一化词项列表（保留重复以支持 TF，有界防大输出放大）。 */
export function tokenizeForSearch(text: string): string[] {
  const tokens: string[] = []
  const slice = text.length > MAX_INDEXED_CHARS ? text.slice(0, MAX_INDEXED_CHARS) : text
  WORD_OR_CJK_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = WORD_OR_CJK_RE.exec(slice)) !== null) {
    if (tokens.length >= MAX_INDEXED_TOKENS) break
    const seg = match[0]
    if (FIRST_CJK_RE.test(seg[0] ?? "")) {
      const len = seg.length
      for (let i = 0; i < len && tokens.length < MAX_INDEXED_TOKENS; i += 1) {
        const ch = seg[i]
        if (ch !== undefined) tokens.push(ch)
        if (i + 1 < len && tokens.length < MAX_INDEXED_TOKENS) tokens.push(seg.slice(i, i + 2))
      }
    } else if (seg.length > MAX_CAMEL_SPLIT_LEN) {
      // 超长连续字符串（如 base64/minified bundle）：只保留前缀，避免同步事务内 CPU/DB 爆炸。
      tokens.push(seg.slice(0, 64).toLowerCase())
    } else {
      tokens.push(seg.toLowerCase())
      const parts = seg.replace(CAMEL_BOUNDARY_RE, "$1_$2").toLowerCase().split("_")
      if (parts.length > 1) {
        for (const part of parts) {
          if (tokens.length >= MAX_INDEXED_TOKENS) break
          if (part.length >= 2) tokens.push(part)
        }
      }
    }
  }
  return tokens
}

/** 32 位整数 popcount（SWAR，纯 JS 零查表，极快）。 */
function popcount32(x: number): number {
  let v = x | 0
  v -= (v >>> 1) & 0x55555555
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333)
  v = (v + (v >>> 4)) & 0x0f0f0f0f
  return Math.imul(v, 0x01010101) >>> 24
}

/** 将单位向量按符号位压成 1-bit 打包数组（256 维 → 8 个 uint32 = 32 字节）。 */
export function quantizeTo1Bit(vec: Float32Array | Int8Array): Uint32Array {
  const words = Math.ceil(vec.length / 32)
  const out = new Uint32Array(words)
  for (let i = 0; i < vec.length; i += 1) {
    if ((vec[i] ?? 0) >= 0) {
      const w = i >>> 5
      out[w] = (out[w] ?? 0) | (1 << (i & 31))
    }
  }
  return out
}

/** 计算两个 1-bit 向量的相同位数（越大越相似）。 */
export function hammingSimilarity1Bit(
  query: Uint32Array,
  corpus: Uint32Array,
  corpusOffset: number,
  wordsPerVec: number,
): number {
  let diff = 0
  for (let w = 0; w < wordsPerVec; w += 1) {
    diff += popcount32((query[w] ?? 0) ^ (corpus[corpusOffset + w] ?? 0))
  }
  return wordsPerVec * 32 - diff
}

/** 计算两个 int8 向量的整数点积（用于 Top-K 精排）。 */
export function dotInt8(a: Int8Array, b: Int8Array): number {
  const len = Math.min(a.length, b.length)
  let sum = 0
  for (let i = 0; i < len; i += 1) {
    sum += (a[i] ?? 0) * (b[i] ?? 0)
  }
  return sum
}

/**
 * 超短消息向量精排平滑系数：
 * 静态词袋向量对 3–12 字超短口语（如「怎么修」「继续」）局部余弦易虚高，
 * 用温和的饱和曲线 `0.65 + 0.35 * min(1, len / 32)` 轻微压低超短噪音，
 * 同时保留 ≥ 32 字符的正常正文完全无损（1.0），且绝不影响 BM25 精确命中。
 */
export function shortMessageVectorDamping(textLength: number): number {
  if (!Number.isFinite(textLength) || textLength <= 0) return 0.65
  if (textLength >= 32) return 1
  return 0.65 + 0.35 * (textLength / 32)
}

/**
 * 覆盖率门控零掉点混合融合输入项。
 * `bm25Score` / `vecScore` 均越大越相关。
 */
export interface RankedCandidate {
  readonly id: number
  readonly score: number
}

/**
 * 覆盖率门控混合融合（Coverage-Gated Hybrid）：
 * - `bm25TopCoverage`：BM25 Top-1 命中的 query 词项占比（0..1）；
 * - 覆盖率高（≥ 0.30）时 BM25 占 65% 主导锚定，向量仅以高于中位背景的 margin 辅助加分；
 * - 覆盖率低（如跨语言查询）时权重平滑切向向量，确保召回暴涨且不拖累同语言精确检索；
 * - 当向量候选为空时退回纯 BM25（权重 1），避免覆盖率为 0 时误丢弃所有 BM25 命中。
 */
export function mergeCoverageGatedHybrid(params: {
  readonly bm25: readonly RankedCandidate[]
  readonly vector: readonly RankedCandidate[]
  readonly bm25TopCoverage: number
  readonly limit: number
}): RankedCandidate[] {
  const { bm25, vector, bm25TopCoverage, limit } = params
  const scores = new Map<number, number>()
  const safeCoverage = Number.isFinite(bm25TopCoverage) ? Math.max(0, bm25TopCoverage) : 0
  const covRatio = Math.min(1, safeCoverage / 0.3)
  const covGate = covRatio * covRatio
  const wBm25 = bm25.length === 0 ? 0 : vector.length === 0 ? 1 : 0.65 * covGate
  const wVec = vector.length === 0 ? 0 : 1 - wBm25

  if (bm25.length > 0 && wBm25 > 0) {
    const bTop = Math.max(bm25[0]?.score ?? 0, 1e-6)
    for (let r = 0; r < bm25.length; r += 1) {
      const item = bm25[r]
      if (item === undefined) continue
      const contrib = wBm25 * (0.65 * (item.score / bTop) + 0.35 * (20 / (20 + r)))
      scores.set(item.id, (scores.get(item.id) ?? 0) + contrib)
    }
  }

  if (vector.length > 0 && wVec > 0) {
    const vTop = vector[0]?.score ?? 0
    const vMid = vector.length < 3 ? 0.15 : (vector[Math.floor(vector.length / 2)]?.score ?? 0)
    const vSpan = Math.max(vTop - vMid, 0.08)
    for (let r = 0; r < vector.length; r += 1) {
      const item = vector[r]
      if (item === undefined) continue
      const vNorm = Math.max(0, (item.score - vMid) / vSpan)
      const contrib = wVec * (0.6 * vNorm + 0.4 * (20 / (20 + r)))
      scores.set(item.id, (scores.get(item.id) ?? 0) + contrib)
    }
  }

  return [...scores.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(0, limit))
}
