/**
 * 显示宽度工具：按终端列宽（含 CJK 双宽）计算与截断文本。
 *
 * 输入：任意字符串 + 目标列数。
 * 输出：显示列宽、截断后的字符串与补齐后的字符串。
 * 预期：CJK / 全角 / emoji 按 2 列计，组合字符与零宽字符按 0 列计；
 *       截断不切断双宽字符的一半，超长时以省略号收尾；
 *       本模块零运行时依赖，可被 shared 与 TUI 共同引用。
 */

/** 双宽码点区间（CJK、全角、韩文、emoji 等占 2 列的范围）。 */
const WIDE_RANGES: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f],
  [0x2329, 0x232a],
  [0x2e80, 0x303e],
  [0x3040, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f300, 0x1f64f],
  [0x1f900, 0x1f9ff],
  [0x20000, 0x3fffd],
]

/** 零宽码点区间（组合标记、变化选择符、零宽空格等占 0 列）。 */
const ZERO_RANGES: readonly (readonly [number, number])[] = [
  [0x0300, 0x036f],
  [0x200b, 0x200f],
  [0xfe00, 0xfe0f],
]

/** 输入：码点；输出：该码点是否落在任一区间内。 */
function inRanges(code: number, ranges: readonly (readonly [number, number])[]): boolean {
  for (const [low, high] of ranges) {
    if (code >= low && code <= high) return true
  }
  return false
}

/**
 * 输入：单个码点（code point）。
 * 输出：0、1 或 2（该字符占的终端列数）。
 * 预期：控制字符按 0 列计，避免把换行/制表符算进列宽。
 */
export function charDisplayWidth(code: number): number {
  if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return 0
  if (inRanges(code, ZERO_RANGES)) return 0
  if (inRanges(code, WIDE_RANGES)) return 2
  return 1
}

/**
 * 输入：任意字符串。
 * 输出：字符串的显示列宽（CJK 按 2 列累加）。
 * 预期：按码点迭代，代理对字符只计一次。
 */
export function displayWidth(text: string): number {
  let width = 0
  const len = text.length
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0x20 && code < 0x7f) {
      width += 1
      continue
    }
    const cp = text.codePointAt(i) ?? 0
    width += charDisplayWidth(cp)
    if (cp > 0xffff) i += 1
  }
  return width
}

/**
 * 输入：文本 + 最大显示列宽。
 * 输出：不超过 maxWidth 列的字符串；超限时以省略号收尾，不切断双宽字符或零宽修饰符。
 */
export function truncateDisplay(text: string, maxWidth: number): string {
  if (!Number.isFinite(maxWidth) || maxWidth <= 0) return ""
  const limit = Math.floor(maxWidth)
  if (limit <= 0) return ""
  const len = text.length
  if (len === 0) return text
  const contentLimit = limit - 1
  let width = 0
  let cutIndex = -1
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i)
    let charWidth: number
    let step = 1
    if (code >= 0x20 && code < 0x7f) {
      charWidth = 1
    } else {
      const cp = text.codePointAt(i) ?? 0
      charWidth = charDisplayWidth(cp)
      if (cp > 0xffff) step = 2
    }
    if (cutIndex === -1 && width + charWidth > contentLimit) {
      cutIndex = i
    }
    width += charWidth
    if (width > limit) {
      if (limit === 1) return "…"
      return `${text.slice(0, cutIndex)}…`
    }
    if (step === 2) i += 1
  }
  return text
}
