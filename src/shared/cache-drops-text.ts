/**
 * 文本码点计量与截取。
 *
 * 输入：任意文本（可能含代理对字符）。
 * 输出：按 Unicode 码点计的长度、子串与首个差异下标。
 * 预期：语义与 `Array.from(text)` 切片一致，但零临时数组分配；偏移均以码点计。
 */

/** 摘录在断点前保留的码点数。 */
export const EXCERPT_LEAD = 40
/** 摘录总长（码点）。 */
export const EXCERPT_LENGTH = 96

/**
 * 输入：文本。
 * 输出：Unicode 码点长度（与 `Array.from(text).length` 等价，零数组分配）。
 */
export function codePointLength(text: string): number {
  const n = text.length
  let count = 0
  for (let i = 0; i < n; i += 1) {
    const unit = text.charCodeAt(i)
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < n) {
      const low = text.charCodeAt(i + 1)
      if (low >= 0xdc00 && low <= 0xdfff) i += 1
    }
    count += 1
  }
  return count
}

/**
 * 输入：文本 + 起始码点下标 + 最大截取码点数。
 * 输出：截取后的子串 + 原文是否超过截取终点。
 * 预期：语义与 `Array.from(text).slice(start, start + limit).join("")` 完全一致，零临时数组分配。
 */
export function sliceCodePoints(
  text: string,
  startCp: number,
  limitCp: number,
): { readonly text: string; readonly truncated: boolean } {
  const n = text.length
  if (limitCp <= 0 || n === 0) return { text: "", truncated: n > 0 && startCp === 0 }
  let cp = 0
  let startIdx = n
  let endIdx = n
  const endCp = startCp + limitCp
  for (let i = 0; i < n; ) {
    if (cp === startCp) startIdx = i
    if (cp === endCp) {
      endIdx = i
      return { text: text.slice(startIdx, endIdx), truncated: true }
    }
    const unit = text.charCodeAt(i)
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < n) {
      const low = text.charCodeAt(i + 1)
      i += low >= 0xdc00 && low <= 0xdfff ? 2 : 1
    } else {
      i += 1
    }
    cp += 1
  }
  if (cp <= startCp) return { text: "", truncated: false }
  return { text: text.slice(startIdx, endIdx), truncated: false }
}

/**
 * 输入：两段文本。
 * 输出：首个不同 Unicode 码点的下标；完全相同返回较短者的码点长度。
 * 预期：零数组分配，按 UTF-16 同步步进。
 */
export function firstDiffCodePoint(left: string, right: string): number {
  const leftLen = left.length
  const rightLen = right.length
  let li = 0
  let ri = 0
  let cp = 0
  while (li < leftLen && ri < rightLen) {
    const lu = left.charCodeAt(li)
    const ru = right.charCodeAt(ri)
    let lc = lu
    let lStep = 1
    if (lu >= 0xd800 && lu <= 0xdbff && li + 1 < leftLen) {
      const low = left.charCodeAt(li + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        lc = ((lu - 0xd800) << 10) + (low - 0xdc00) + 0x10000
        lStep = 2
      }
    }
    let rc = ru
    let rStep = 1
    if (ru >= 0xd800 && ru <= 0xdbff && ri + 1 < rightLen) {
      const low = right.charCodeAt(ri + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        rc = ((ru - 0xd800) << 10) + (low - 0xdc00) + 0x10000
        rStep = 2
      }
    }
    if (lc !== rc) return cp
    li += lStep
    ri += rStep
    cp += 1
  }
  return cp
}
