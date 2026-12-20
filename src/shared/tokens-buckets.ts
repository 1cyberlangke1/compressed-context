/**
 * 13 桶字符计数（桶定义与单次扫描）。
 *
 * 输入：纯文本。
 * 输出：`Record<BucketName, number>` 桶计数（原地累加到目标对象）。
 * 预期：单次左到右扫描把字符分进 13 个桶；文本到 token 的折算（缓存/定价）在 `tokens-pricing.ts`。
 */
/**
 * 13 个桶：按 BPE 实际行为切，而不是按 Unicode 区块。
 * `cjk` 含汉字/假名/谚文/全角标点；`other` 是非 ASCII 非 CJK 的其余字符。
 */
export type BucketName =
  | "cjk"
  | "latin"
  | "other"
  | "num"
  | "ws"
  | "asciiPunct"
  | "punctRun"
  | "word2"
  | "word35"
  | "word68"
  | "longChars"
  | "camel"
  | "caps"

/** 桶的固定顺序：存储与 RPC 都按这个下标对齐。 */
export const BUCKET_NAMES: readonly BucketName[] = [
  "cjk",
  "latin",
  "other",
  "num",
  "ws",
  "asciiPunct",
  "punctRun",
  "word2",
  "word35",
  "word68",
  "longChars",
  "camel",
  "caps",
]

/** 每桶计数。 */
export type BucketCounts = Readonly<Record<BucketName, number>>
/** 每桶系数（每字符/每单位折算多少 token）。 */
export type BucketCoefs = Readonly<Record<BucketName, number>>

/**
 * 离线拟合的先验系数（参考 o200k_base，36k 真实会话文本，out-of-sample MAE 5.96%）。
 * 运行时会被按模型学到的值替代；没有样本时就是这套。
 */
export const DEFAULT_BUCKET_COEFS: BucketCoefs = {
  cjk: 0.8325,
  latin: 0.1476,
  other: 1.2097,
  num: 1.5307,
  ws: 0.1785,
  asciiPunct: 0.1586,
  punctRun: 0.6493,
  word2: 0.6592,
  word35: 0.3047,
  word68: 0.0463,
  longChars: 0,
  camel: 0.4249,
  caps: 0.0932,
}

/** 输入：无；输出：全零桶计数。 */
export function emptyBuckets(): Record<BucketName, number> {
  return {
    cjk: 0,
    latin: 0,
    other: 0,
    num: 0,
    ws: 0,
    asciiPunct: 0,
    punctRun: 0,
    word2: 0,
    word35: 0,
    word68: 0,
    longChars: 0,
    camel: 0,
    caps: 0,
  }
}

/** ASCII 分类位：128 字节查找表覆盖空格/数字/字母/标点/大小写，热路径免函数调用。 */
const ASCII_SPACE = 1
const ASCII_DIGIT = 2
const ASCII_LETTER = 4
const ASCII_PUNCT = 8
const ASCII_UPPER = 16
const ASCII_LOWER = 32

/** 输入：无；输出：128 字节 ASCII 分类表（下标即码点，值是分类位组合）。 */
function buildAsciiLut(): Uint8Array {
  const lut = new Uint8Array(128)
  for (let code = 0; code < 128; code += 1) {
    let bits = 0
    if (isSpaceCode(code)) bits |= ASCII_SPACE
    if (isDigitCode(code)) bits |= ASCII_DIGIT
    if (isLetterCode(code)) bits |= ASCII_LETTER
    if (isAsciiPunctCode(code)) bits |= ASCII_PUNCT
    if (code >= 0x41 && code <= 0x5a) bits |= ASCII_UPPER
    if (code >= 0x61 && code <= 0x7a) bits |= ASCII_LOWER
    lut[code] = bits
  }
  return lut
}

const ASCII_LUT = buildAsciiLut()

/**
 * 输入：文本 + 目标可变桶计数对象。
 * 输出：无（原地累加）。
 * 预期：单次左到右扫描，ASCII 词零子串分配；astral 字符按一个 `other` 计，与 `bucketize` 逐桶严格一致。
 */
export function accumulateBuckets(text: string, b: Record<BucketName, number>): void {
  let cjk = 0
  let latin = 0
  let other = 0
  let num = 0
  let ws = 0
  let asciiPunct = 0
  let punctRun = 0
  let word2 = 0
  let word35 = 0
  let word68 = 0
  let longChars = 0
  let camel = 0
  let caps = 0
  const n = text.length
  const lut = ASCII_LUT
  let i = 0
  while (i < n) {
    const unit = text.charCodeAt(i)
    if (unit < 128) {
      const firstBits = lut[unit] ?? 0
      if ((firstBits & ASCII_LETTER) !== 0) {
        let j = i + 1
        let hasNonAscii = false
        let allAsciiUpper = (firstBits & ASCII_LOWER) === 0
        let wordCamel = 0
        let prevCode = unit
        while (j < n) {
          const next = text.charCodeAt(j)
          if (next < 128) {
            const nb = lut[next] ?? 0
            if ((nb & ASCII_LETTER) === 0) break
            if ((nb & ASCII_LOWER) !== 0) allAsciiUpper = false
            else if (prevCode >= 0x61 && prevCode <= 0x7a) wordCamel += 1
          } else if (isLetterCode(next)) {
            hasNonAscii = true
          } else {
            break
          }
          prevCode = next
          j += 1
        }
        const length = j - i
        latin += length
        let isAllUpper = allAsciiUpper
        if (hasNonAscii && length >= 2) {
          const word = text.slice(i, j)
          isAllUpper = word === word.toUpperCase()
        }
        if (length >= 2 && isAllUpper) caps += length
        else if (length <= 2) word2 += 1
        else if (length <= 5) word35 += 1
        else if (length <= 8) word68 += 1
        else longChars += length
        camel += wordCamel
        i = j
        continue
      }
      if ((firstBits & ASCII_SPACE) !== 0) {
        let j = i + 1
        while (j < n) {
          const u = text.charCodeAt(j)
          if (u < 128) {
            if (((lut[u] ?? 0) & ASCII_SPACE) === 0) break
            j += 1
          } else if (isSpaceCode(u)) {
            j += 1
          } else {
            break
          }
        }
        ws += 1
        i = j
        continue
      }
      if ((firstBits & ASCII_DIGIT) !== 0) {
        let j = i + 1
        let count = 1
        while (j < n) {
          const next = text.charCodeAt(j)
          if (next >= 128 || ((lut[next] ?? 0) & ASCII_DIGIT) === 0) break
          count += 1
          j += 1
        }
        num += Math.ceil(count / 3)
        i = j
        continue
      }
      if ((firstBits & ASCII_PUNCT) !== 0) {
        let j = i + 1
        let count = 1
        while (j < n) {
          const next = text.charCodeAt(j)
          if (next >= 128 || ((lut[next] ?? 0) & ASCII_PUNCT) === 0) break
          count += 1
          j += 1
        }
        punctRun += 1
        asciiPunct += count
        i = j
        continue
      }
      other += 1
      i += 1
      continue
    }

    const code = unit >= 0xd800 && unit <= 0xdbff ? (text.codePointAt(i) ?? unit) : unit
    const size = code > 0xffff ? 2 : 1

    if (isSpaceCode(code)) {
      let j = i + size
      while (j < n) {
        const u = text.charCodeAt(j)
        const next = u >= 0xd800 && u <= 0xdbff ? (text.codePointAt(j) ?? u) : u
        if (!((next < 128 && ((lut[next] ?? 0) & ASCII_SPACE) !== 0) || (next >= 128 && isSpaceCode(next)))) break
        j += next > 0xffff ? 2 : 1
      }
      ws += 1
      i = j
      continue
    }

    if (isCjkCode(code)) {
      let j = i
      let count = 0
      while (j < n) {
        const u = text.charCodeAt(j)
        if (u >= 0x4e00 && u <= 0x9fff) {
          count += 1
          j += 1
          continue
        }
        if (u < 0xd800 || u > 0xdbff) {
          if (!isCjkCode(u)) break
          count += 1
          j += 1
          continue
        }
        const next = text.codePointAt(j) ?? u
        if (!isCjkCode(next)) break
        count += 1
        j += next > 0xffff ? 2 : 1
      }
      cjk += count
      i = j
      continue
    }

    if (isLetterCode(code)) {
      let j = i
      let hasNonAscii = false
      let allAsciiUpper = true
      let wordCamel = 0
      let prevCode = 0
      while (j < n) {
        const next = text.charCodeAt(j)
        if (next < 128) {
          if (((lut[next] ?? 0) & ASCII_LETTER) === 0) break
        } else if (!isLetterCode(next)) break
        if (next >= 0x80) {
          hasNonAscii = true
        } else if (next >= 0x61 && next <= 0x7a) {
          allAsciiUpper = false
        }
        if (j > i && next >= 0x41 && next <= 0x5a && prevCode >= 0x61 && prevCode <= 0x7a) {
          wordCamel += 1
        }
        prevCode = next
        j += 1
      }
      const length = j - i
      latin += length
      let isAllUpper = allAsciiUpper
      if (hasNonAscii && length >= 2) {
        const word = text.slice(i, j)
        isAllUpper = word === word.toUpperCase()
      }
      if (length >= 2 && isAllUpper) caps += length
      else if (length <= 2) word2 += 1
      else if (length <= 5) word35 += 1
      else if (length <= 8) word68 += 1
      else longChars += length
      camel += wordCamel
      i = j
      continue
    }

    // 其余（emoji、全角符号、西里尔、变体选择符…）统一计入 other。
    other += 1
    i += size
  }

  b.cjk += cjk
  b.latin += latin
  b.other += other
  b.num += num
  b.ws += ws
  b.asciiPunct += asciiPunct
  b.punctRun += punctRun
  b.word2 += word2
  b.word35 += word35
  b.word68 += word68
  b.longChars += longChars
  b.camel += camel
  b.caps += caps
}

/** 输入：码点；输出：是否空白。 */
function isSpaceCode(code: number): boolean {
  return (
    (code >= 0x09 && code <= 0x0d) ||
    code === 0x20 ||
    code === 0x85 ||
    code === 0xa0 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  )
}

/** 输入：码点；输出：是否 CJK 类（汉字/假名/谚文/CJK 标点/全角）。 */
function isCjkCode(code: number): boolean {
  if (code >= 0x4e00 && code <= 0x9fff) return true
  if (code < 0x2e80) return false
  return (
    (code >= 0x3000 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0x2e80 && code <= 0x2fff) ||
    (code >= 0x3100 && code <= 0x318f) ||
    (code >= 0x31f0 && code <= 0x31ff) ||
    (code >= 0xa000 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0x20000 && code <= 0x2fa1f)
  )
}

/** 输入：码点；输出：是否十进制数字。 */
function isDigitCode(code: number): boolean {
  return code >= 0x30 && code <= 0x39
}

/** 输入：码点；输出：是否字母（ASCII + 带音标拉丁扩展）。 */
function isLetterCode(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || (code >= 0xc0 && code <= 0x24f)
}

/** 输入：码点；输出：是否 ASCII 标点（逗号句号等，单引号除外）。 */
function isAsciiPunctCode(code: number): boolean {
  if (code === 0x27) return false
  return (code >= 0x21 && code <= 0x2f) || (code >= 0x3a && code <= 0x40) || (code >= 0x5b && code <= 0x60) || (code >= 0x7b && code <= 0x7e)
}
