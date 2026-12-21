/**
 * 硬 UTF-8 字节顶与框架开销（纯逻辑，零依赖）。
 *
 * 输入：文本、字节总数、消息数、工具数、媒体 token。
 * 输出：`ceil(字节 + O_msg*N_msg + O_tools + O_media)`，即任何 BPE 类分词下
 *       token 数都不得超过的保守上界。
 * 预期：单 token 至少对应一个 UTF-8 字节（特殊 token 除外，靠框架开销兜底），
 *       因此该界对未见分词器与未见字符分布同样成立；它只作钳位，不作点估算。
 */

/** 每条消息的框架开销（角色标记、分隔符、特殊 token 的保守预留）。 */
export const MESSAGE_OVERHEAD_TOKENS = 16
/** 每个工具定义的框架开销（名称/参数名/schema 标记的保守预留）。 */
export const TOOL_OVERHEAD_TOKENS = 32

/**
 * 输入：任意字符串。
 * 输出：其 UTF-8 编码字节数。
 * 预期：手动按码点计数，不依赖 `TextEncoder` 的运行环境差异；
 *       孤立代理项按替换字符（3 字节）计，与主流编码器行为一致。
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0
  const len = text.length
  for (let i = 0; i < len; i += 1) {
    const unit = text.charCodeAt(i)
    if (unit < 0x80) {
      bytes += 1
      continue
    }
    if (unit < 0x800) {
      bytes += 2
      continue
    }
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = i + 1 < len ? text.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i += 1
      } else {
        bytes += 3
      }
      continue
    }
    bytes += 3
  }
  return bytes
}

/**
 * 输入：总 UTF-8 字节数、消息数、工具数、媒体 token（已按表格估算）。
 * 输出：硬上界 token 数（向上取整）。
 * 预期：`mediaTokens` 原样加入；调用方须保证它已含在总界内时不要重复叠加。
 */
export function hardCeilingFromBytes(
  bytes: number,
  messageCount: number,
  toolCount: number,
  mediaTokens: number,
): number {
  const nonNegFinite = (value: number): number =>
    Number.isFinite(value) && value > 0 ? value : 0
  const nonNegInt = (value: number): number =>
    Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
  const total =
    nonNegFinite(bytes) +
    nonNegInt(messageCount) * MESSAGE_OVERHEAD_TOKENS +
    nonNegInt(toolCount) * TOOL_OVERHEAD_TOKENS +
    nonNegFinite(mediaTokens)
  return Math.ceil(total)
}
