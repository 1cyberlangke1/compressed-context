/**
 * TUI 面板设置：类型与枚举（从 `schema-kit.ts` 的声明表派生）。
 *
 * 输入：`SETTINGS_SPEC` / `MODEL_OVERRIDE_SPEC` 声明表。
 * 输出：`CompressionSettings` / `Settings` / `ModelOverride` 等结构类型与取值枚举。
 * 预期：类型与声明同源——新增字段只改声明表，服务端设置、按模型覆盖、生效设置与
 *       完整设置的类型自动跟随，不再各写一份接口慢慢漂移。
 */

import {
  MODEL_OVERRIDE_FIELDS as SPEC_MODEL_OVERRIDE_FIELDS,
  SETTINGS_SPEC,
  type ContextLimit,
  type DefValue,
  type ModelOverrideField,
  type ModelOverrideSpec,
  type ServerSpecValues,
  type SpecValues,
} from "./schema-kit.ts"

export type { ContextLimit, ModelOverrideField }

/** 界面语言设置的可选值；来自声明表的枚举元组。 */
export const LOCALE_SETTINGS = SETTINGS_SPEC.locale.values

export type LocaleSetting = (typeof LOCALE_SETTINGS)[number]

/** 摘要语言；auto 跟随源对话。来自声明表的枚举元组。 */
export const SUMMARY_LANGUAGES = SETTINGS_SPEC.summaryLanguage.values

export type SummaryLanguage = (typeof SUMMARY_LANGUAGES)[number]

/** 摘要格式：JSON 结构化、自由 Markdown，或模型间高密度 Babel。来自声明表的枚举元组。 */
export const SUMMARY_FORMATS = SETTINGS_SPEC.summaryFormat.values

export type SummaryFormat = (typeof SUMMARY_FORMATS)[number]

export const DEFAULT_SUMMARY_FORMAT: SummaryFormat = SETTINGS_SPEC.summaryFormat.defaultValue

/** 计费守护摆放方式的可选值；来自声明表的枚举元组。 */
export const BILLING_GUARD_PLACEMENTS = SETTINGS_SPEC.billingGuardPlacement.values

export type BillingGuardPlacement = (typeof BILLING_GUARD_PLACEMENTS)[number]

/** 输入：任意值；输出：是否是合法摘要格式。 */
export function isSummaryFormat(value: unknown): value is SummaryFormat {
  return typeof value === "string" && (SUMMARY_FORMATS as readonly string[]).includes(value)
}

/** 服务端关心的压缩设置：声明表里 `server: true` 的字段子集。 */
export type CompressionSettings = ServerSpecValues<typeof SETTINGS_SPEC>

/** 允许按模型覆盖的字段键列表；由覆盖声明表派生，与声明严格同序。 */
export const MODEL_OVERRIDE_FIELDS: readonly ModelOverrideField[] = SPEC_MODEL_OVERRIDE_FIELDS

/** 单条模型覆盖：只写要改的字段，没写的继承全局默认；字段与类型来自覆盖声明表。 */
export type ModelOverride = { -readonly [K in keyof ModelOverrideSpec]?: DefValue<ModelOverrideSpec[K]> }

/** 合并后实际生效的设置：窗口一定存在（模型覆盖值或声明默认值 `"auto"`）。 */
export type ScopedSettings = CompressionSettings & { readonly contextLimit: ContextLimit }

/** 模型身份；`providerID/id` 用于精确匹配，`id` 单独用于「仅模型名」匹配。 */
export interface ModelIdentity {
  readonly providerID: string
  readonly id: string
}

/**
 * 完整设置：声明表全部字段 + 按模型覆盖容器。
 * 预期：`models` 是唯一不进声明表标量字段的容器，由覆盖声明表单独归一化。
 */
export type Settings = SpecValues<typeof SETTINGS_SPEC> & {
  /** 按模型覆盖；键是 `providerID/modelID` 或单独的 `modelID`。空对象表示全部继承默认。 */
  models: Record<string, ModelOverride>
}
