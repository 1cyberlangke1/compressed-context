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

/** 输入：文本与 UTF-16 索引；输出：当前码点值与 UTF-16 步长（1 或 2）。 */
function readCodePointStep(text: string, index: number): { readonly code: number; readonly step: 1 | 2 } {
  const unit = text.charCodeAt(index)
  if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < text.length) {
    const low = text.charCodeAt(index + 1)
    if (low >= 0xdc00 && low <= 0xdfff) {
      return { code: ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000, step: 2 }
    }
  }
  return { code: unit, step: 1 }
}

/**
 * 输入：文本。
 * 输出：Unicode 码点长度（与 `Array.from(text).length` 等价，零数组分配）。
 */
export function codePointLength(text: string): number {
  const n = text.length
  let count = 0
  for (let i = 0; i < n; ) {
    i += readCodePointStep(text, i).step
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
  const safeStart = startCp < 0 ? 0 : startCp
  if (limitCp <= 0 || n === 0) return { text: "", truncated: n > 0 && codePointLength(text) > safeStart }
  let cp = 0
  let startIdx = n
  const endCp = safeStart + limitCp
  for (let i = 0; i < n; ) {
    if (cp === safeStart) startIdx = i
    if (cp === endCp) {
      return { text: text.slice(startIdx, i), truncated: true }
    }
    i += readCodePointStep(text, i).step
    cp += 1
  }
  if (cp <= safeStart) return { text: "", truncated: false }
  return { text: text.slice(startIdx, n), truncated: false }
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
    const l = readCodePointStep(left, li)
    const r = readCodePointStep(right, ri)
    if (l.code !== r.code) return cp
    li += l.step
    ri += r.step
    cp += 1
  }
  return cp
}
