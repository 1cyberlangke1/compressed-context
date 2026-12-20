import { mixRgb as mix, parseHex, toHex, type Rgb } from "../../shared/model-color.ts"

export { mix, toHex, type Rgb }

/** 主题色解析不出来时的兜底色：成功 / 警告 / 错误。 */
export const FALLBACK_SUCCESS: Rgb = [34, 197, 94]
export const FALLBACK_WARNING: Rgb = [234, 179, 8]
export const FALLBACK_ERROR: Rgb = [239, 68, 68]

/** 输入：颜色值（hex 字符串或 OpenTUI RGBA）；输出：RGB。 */
export function toRgb(value: unknown): Rgb | undefined {
  if (typeof value === "string") return parseHex(value)
  if (typeof value === "object" && value !== null) {
    const color = value as { readonly r?: unknown; readonly g?: unknown; readonly b?: unknown }
    if (
      typeof color.r === "number" &&
      typeof color.g === "number" &&
      typeof color.b === "number" &&
      Number.isFinite(color.r) &&
      Number.isFinite(color.g) &&
      Number.isFinite(color.b)
    ) {
      // OpenTUI 的 RGBA.r/g/b 是 0-1 归一化值，钳紧后转成 0-255。
      const unit = (v: number): number => Math.min(1, Math.max(0, v)) * 255
      return [unit(color.r), unit(color.g), unit(color.b)]
    }
  }
  return undefined
}

/** 输入：主题色 + 回退 RGB；输出：hex 字符串。 */
export function themeHex(value: unknown, fallback: Rgb): string {
  return toHex(toRgb(value) ?? fallback)
}
