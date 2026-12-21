/**
 * TUI 面板设置：旧数据迁移与合法化（由 `schema-kit.ts` 声明驱动）。
 *
 * 输入：storage 里任意形状的旧设置对象（可能缺字段、类型不对）。
 * 输出：补齐后的合法 `Settings` / 单条 `ModelOverride`。
 * 预期：绝不抛错；逐字段走声明的宽容归一化（含文本形态迁移钩子），非法回退声明默认值；
 *       配置写入只保留与继承值不同的字段，最终可从文件复原。
 */

import { MODEL_OVERRIDE_SPEC, SETTINGS_SPEC, normalizeOptionalRecord, normalizeRecord } from "./schema-kit.ts"
import type { ModelOverride, Settings } from "./settings-types.ts"

/**
 * 输入：任意值；输出：单条模型覆盖。
 * 预期：只保留合法字段；一个合法字段都没有时返回 undefined，避免配置里留空对象。
 */
export function normalizeModelOverride(value: unknown): ModelOverride | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const normalized = normalizeOptionalRecord(MODEL_OVERRIDE_SPEC, value as Record<string, unknown>)
  return Object.keys(normalized).length === 0 ? undefined : normalized
}

/**
 * 输入：配置里的 `models` 值；输出：键 → 覆盖的映射。
 * 预期：空键、含空白的键、非法条目、没有合法字段的条目全部丢弃；绝不抛错。
 */
export function normalizeModelOverrides(value: unknown): Record<string, ModelOverride> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {}
  const result: Record<string, ModelOverride> = {}
  for (const [rawKey, rawValue] of Object.entries(value as Record<string, unknown>)) {
    const key = rawKey.trim()
    if (key.length === 0 || /\s/.test(key) || key === "__proto__" || key === "constructor" || key === "prototype") continue
    const override = normalizeModelOverride(rawValue)
    if (override !== undefined) result[key] = override
  }
  return result
}

/**
 * 输入：任意设置对象（可能来自旧版本、缺字段或类型不对）。
 * 输出：补齐后的合法设置。
 * 预期：用于启动时迁移 storage 里的旧数据，绝不抛错；旧的绝对值字段不再读取，统一回到百分比默认；
 *       不在声明表里的键（包括旧的全局 `contextLimit`）一律忽略。
 */
export function normalizeSettings(value: Readonly<Record<string, unknown>>): Settings {
  return {
    ...normalizeRecord(SETTINGS_SPEC, value),
    models: normalizeModelOverrides(value["models"]),
  }
}

/**
 * 输入：插件 options 的原始值（可能缺失或类型不对）。
 * 输出：合法的初始设置。
 * 预期：非法值回退默认值，绝不抛错。
 */
export function initialSettings(options: Readonly<Record<string, unknown>>): Settings {
  return normalizeSettings(options)
}
