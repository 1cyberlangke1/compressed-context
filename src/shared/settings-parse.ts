/**
 * TUI 面板设置：输入清洗与百分比 / token 文本解析。
 *
 * 输入：任意未知值、用户键入的百分比或 token 文本。
 * 输出：合法的数值、百分比或 `undefined`（未设置 / 非法）。
 * 预期：值域校验统一走 `schema-kit.ts` 的声明（宽容归一化）；文本解析（百分比/token 写法）
 *       仍在此处理。全局字段非法时由调用方回退声明默认值；单条模型覆盖非法时返回
 *       `undefined` 表示不设置，两套语义靠导出函数与 `readOptional*` 内部函数区分。
 */

import { CONTEXT_LIMIT_SETTING, SETTINGS_SPEC, parseTokenText } from "./schema-kit.ts"
import {
  MAX_SUMMARY_PERCENT,
  MIN_SUMMARY_BLOCK_CHARS,
  MIN_SUMMARY_PERCENT,
  SUMMARY_WINDOW_RESERVE,
} from "./settings-defaults.ts"
import type { ContextLimit, LocaleSetting, SummaryLanguage } from "./settings-types.ts"
import { LOCALE_SETTINGS, SUMMARY_LANGUAGES } from "./settings-types.ts"

/** 输入：任意值；输出：是否是合法语言设置。 */
export function isLocaleSetting(value: unknown): value is LocaleSetting {
  return typeof value === "string" && (LOCALE_SETTINGS as readonly string[]).includes(value)
}

/** 输入：任意值；输出：是否是合法摘要语言。 */
export function isSummaryLanguage(value: unknown): value is SummaryLanguage {
  return typeof value === "string" && (SUMMARY_LANGUAGES as readonly string[]).includes(value)
}

/** 输入：任意值；输出：合法的主动压缩提醒增长量；0 表示关闭。 */
export function readNudgeGrowthTokens(value: unknown, fallback: number): number {
  return SETTINGS_SPEC.nudgeGrowthTokens.normalizeOptional(value) ?? fallback
}

/** 输入：任意值；输出：合法的窗口百分比（保留一位小数）。 */
export function readSummaryPercent(value: unknown, fallback: number): number {
  return SETTINGS_SPEC.summaryBlockPercent.normalizeOptional(value) ?? fallback
}

/** 输入：任意值；输出：配置里的保留压缩块数；不是数字时返回 undefined。预期：不设上下限，填多少用多少。 */
export function readOptionalRecentT1Blocks(value: unknown): number | undefined {
  return SETTINGS_SPEC.recentT1Blocks.normalizeOptional(value)
}

/** 输入：任意值；输出：保留压缩块数；缺失或不是数字时回落到 fallback。 */
export function readRecentT1Blocks(value: unknown, fallback: number): number {
  return readOptionalRecentT1Blocks(value) ?? fallback
}

/**
 * 输入：用户输入的摘要上限文本（`10%` / `20k` / `20000`）+ 当前窗口。
 * 输出：窗口百分比；非法或无法换算返回 undefined。
 * 预期：绝对值按窗口换算；窗口未知时只接受百分比写法。
 */
export function parseSummaryPercent(text: string, windowTokens: number | undefined): number | undefined {
  const trimmed = text.trim()
  if (trimmed.endsWith("%")) {
    const value = Number(trimmed.slice(0, -1))
    if (!Number.isFinite(value)) return undefined
    const percent = Math.round(value * 10) / 10
    if (percent < MIN_SUMMARY_PERCENT || percent > MAX_SUMMARY_PERCENT) return undefined
    return percent
  }
  if (windowTokens === undefined || !Number.isFinite(windowTokens) || windowTokens <= 0) return undefined
  const tokens = parseTokenCount(trimmed, MIN_SUMMARY_BLOCK_CHARS, Math.floor(windowTokens))
  if (tokens === undefined) return undefined
  const percent = Math.round((tokens / windowTokens) * 1000) / 10
  if (percent < MIN_SUMMARY_PERCENT || percent > MAX_SUMMARY_PERCENT) return undefined
  return percent
}

/** 输入：百分比 + 窗口；输出：折算后的字符上限；窗口未知返回 undefined。 */
export function percentToChars(percent: number, windowTokens: number | undefined): number | undefined {
  if (windowTokens === undefined || !Number.isFinite(windowTokens) || windowTokens <= 0) return undefined
  return Math.round((windowTokens * percent) / 100)
}

/**
 * 输入：窗口 token 数。
 * 输出：摘要百分比允许的最大值（扣掉预留）。
 * 预期：窗口未知时返回全局上限；窗口太小放不下最小摘要时返回 MIN。
 */
export function maxSummaryPercent(windowTokens: number | undefined): number {
  if (windowTokens === undefined || !Number.isFinite(windowTokens) || windowTokens <= 0) {
    return MAX_SUMMARY_PERCENT
  }
  const physical = ((windowTokens - SUMMARY_WINDOW_RESERVE) / windowTokens) * 100
  return Math.max(MIN_SUMMARY_PERCENT, Math.min(MAX_SUMMARY_PERCENT, Math.floor(physical)))
}

/**
 * 输入：用户输入的 token 文本（支持 `200k` / `1m` / `200000`）+ 范围。
 * 输出：token 数；非法或越界返回 undefined。
 * 预期：大小写不敏感，允许小数（如 `1.5m`）；解析逻辑在 `schema-kit.ts` 的 `parseTokenText`。
 */
export function parseTokenCount(text: string, min: number, max: number): number | undefined {
  return parseTokenText(text, min, max)
}

/** 输入：用户输入的上下文上限文本；输出：token 数；非法或越界返回 undefined。 */
export function parseTokenLimit(text: string): number | undefined {
  return parseTokenText(text, CONTEXT_LIMIT_SETTING.min, CONTEXT_LIMIT_SETTING.max)
}

/** 输入：任意输入文本；输出：只保留数字 + 结尾单个 k/m 的合法形态。 */
export function sanitizeLimitInput(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^0-9km]/g, "")
  const match = /^(\d*)([km]?)/.exec(cleaned)
  return `${match?.[1] ?? ""}${match?.[2] ?? ""}`
}

/** 输入：任意值；输出：是否是合法上下文上限（文本形态不算合法原始值）。 */
export function isContextLimit(value: unknown): value is ContextLimit {
  return CONTEXT_LIMIT_SETTING.isValid(value)
}

/**
 * 输入：任意值；输出：合法的窗口百分比，非法返回 undefined。
 * 预期：与全局字段同一套范围，但不回退默认值——undefined 表示「没设置」。
 */
export function readOptionalPercent(value: unknown): number | undefined {
  return SETTINGS_SPEC.summaryBlockPercent.normalizeOptional(value)
}

/** 输入：任意值；输出：合法的提醒间隔（0 表示关闭），非法返回 undefined。 */
export function readOptionalNudge(value: unknown): number | undefined {
  return SETTINGS_SPEC.nudgeGrowthTokens.normalizeOptional(value)
}

/** 输入：任意值；输出：合法的上下文上限，非法返回 undefined（文本形态经声明迁移转为数字）。 */
export function readOptionalLimit(value: unknown): ContextLimit | undefined {
  return CONTEXT_LIMIT_SETTING.normalizeOptional(value)
}
