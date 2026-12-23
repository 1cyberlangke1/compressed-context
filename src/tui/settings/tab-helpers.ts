/**
 * `compressed-context` 设置分页构建辅助工具（预设、数值解析、作用域读写与行构造工厂）。
 *
 * 输入：当前设置、文案、作用域、窗口大小与写回回调。
 * 输出：供 `tabs.ts` 使用的 `toggleRow` / `stepperRow` / `langSelectRow` 与模型上限行构造器。
 * 预期：把样板辅助逻辑与声明式分页树分离，保持每个模块职责清晰。
 */

import type { Messages } from "../../i18n/index.ts"
import { formatTokens } from "../../shared/format.ts"
import { effectiveWindow } from "../../shared/model-summary.ts"
import {
  MAX_CONTEXT_LIMIT,
  MIN_CONTEXT_LIMIT,
  maxSummaryPercent,
  parseSummaryPercent,
  parseTokenCount,
  type LocaleSetting,
  type ModelOverride,
  type ModelOverrideField,
  type Settings,
} from "../../shared/settings.ts"
import type { UpdateSettings } from "../types.ts"
import { type SettingsAction } from "./actions.ts"
import {
  stepInPresets,
  type OverrideBadge,
  type SelectOption,
  type SettingsRow,
} from "./kit-types.ts"
import { resolveScoped } from "./models.ts"

/** 全局作用域标识。 */
export const GLOBAL_SCOPE = "__global__"

/** 常用上下文上限预设（供模型作用域 `←/→` 步进）。 */
const LIMIT_PRESETS = [
  64_000,
  100_000,
  128_000,
  200_000,
  256_000,
  300_000,
  400_000,
  512_000,
  768_000,
  1_000_000,
] as const

/** 主动压缩提醒间隔预设（0 = 关闭）。 */
export const NUDGE_PRESETS = [0, 10_000, 25_000, 50_000, 100_000, 150_000, 200_000] as const

/** 解压内联上限预设。 */
export const INLINE_MAX_PRESETS = [2_000, 5_000, 10_000, 20_000, 50_000, 100_000, 200_000, 500_000] as const

/** 语言选项采用母语名（Endonym），新增语种无需互译。 */
function languageOptions(copy: Messages): readonly SelectOption<LocaleSetting>[] {
  return [
    { value: "auto", label: copy.settings.auto },
    { value: "zh", label: copy.languages.zh },
    { value: "en", label: copy.languages.en },
  ]
}

function languageLabel(value: LocaleSetting, copy: Messages): string {
  if (value === "zh") return copy.languages.zh
  if (value === "en") return copy.languages.en
  return copy.settings.auto
}

export function parseNonNegativeInt(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const num = Number(trimmed)
  return Number.isSafeInteger(num) ? num : undefined
}

export function parseBoundedInt(raw: string, min: number, max: number): number | undefined {
  const num = parseNonNegativeInt(raw)
  if (num === undefined || num < min || num > max) return undefined
  return num
}

export interface BuildTabsInput {
  readonly settings: Settings
  readonly copy: Messages
  readonly scope: string
  /** 当前生效（或当前模型原生）窗口 token 数；未知时 undefined。 */
  readonly windowTokens: number | undefined
  readonly updateSettings: UpdateSettings
}

export interface StepperSpec {
  readonly id: SettingsAction
  readonly label: string
  readonly indent?: 0 | 1
  readonly isLastChild?: boolean
  readonly dimmed?: boolean
  readonly field?: ModelOverrideField
  readonly display: string
  readonly preview?: string
  readonly initialEdit: string
  readonly placeholder: string
  readonly onStep: (delta: -1 | 1) => Promise<void>
  readonly parse: (raw: string) => number | undefined
  readonly onCommit: (next: number) => Promise<void>
}

export type NumericGlobalKey =
  | "decompressInlineMax"
  | "decompressTempCap"
  | "decompressTempMaxAgeHours"
  | "cacheDropsThreshold"
  | "cacheDropsMaxRecords"

export type BooleanSettingKey = {
  [K in keyof Settings]: Settings[K] extends boolean ? K : never
}[keyof Settings]

/** 构建与当前作用域绑定的行构造器与模型上限行。 */
export function createTabBuilders(input: BuildTabsInput) {
  const { settings, copy, scope, windowTokens, updateSettings } = input
  const isModelScope = scope !== GLOBAL_SCOPE
  const scoped = isModelScope ? resolveScoped(settings, scope) : undefined
  // 先读取 `settings.models[scope]` 建立 SolidJS `createStore` 响应式订阅，
  // 再用 `Object.hasOwn` 排除原型链继承键，兼顾首次写入刷新与原型安全。
  const isSafeScopeKey = scope !== "__proto__" && scope !== "constructor" && scope !== "prototype"
  const rawOverrideCandidate =
    isModelScope && isSafeScopeKey ? settings.models[scope] : undefined
  const rawOverride: ModelOverride | undefined =
    isModelScope && isSafeScopeKey && Object.hasOwn(settings.models, scope)
      ? rawOverrideCandidate
      : undefined
  const activeWindow =
    scoped !== undefined ? effectiveWindow(scoped, windowTokens) : windowTokens

  const readOwnOverrideField = (field: ModelOverrideField): number | "auto" | undefined => {
    if (rawOverride === undefined) return undefined
    const value = rawOverride[field]
    return Object.hasOwn(rawOverride, field) ? value : undefined
  }

  const badgeOf = (field: ModelOverrideField): OverrideBadge | undefined => {
    if (!isModelScope) return undefined
    return readOwnOverrideField(field) !== undefined ? "overridden" : "inherited"
  }

  const writeOverride = async (
    field: ModelOverrideField,
    value: number | "auto",
  ): Promise<void> => {
    await updateSettings((draft) => {
      const existing = Object.hasOwn(draft.models, scope) ? draft.models[scope] : undefined
      const bucket: ModelOverride = { ...(existing ?? {}) }
      if (field === "contextLimit") bucket.contextLimit = value
      else if (typeof value === "number") bucket[field] = value
      draft.models[scope] = bucket
    })
  }

  const resetOverride = (field: ModelOverrideField): (() => Promise<void>) | undefined => {
    if (!isModelScope || readOwnOverrideField(field) === undefined) return undefined
    return async () => {
      await updateSettings((draft) => {
        const existing = Object.hasOwn(draft.models, scope) ? draft.models[scope] : undefined
        const bucket = { ...(existing ?? {}) }
        Reflect.deleteProperty(bucket, field)
        if (Object.keys(bucket).length === 0) Reflect.deleteProperty(draft.models, scope)
        else draft.models[scope] = bucket
      })
    }
  }

  const overrideProps = (field: ModelOverrideField) => {
    const badge = badgeOf(field)
    const onReset = resetOverride(field)
    return {
      ...(badge !== undefined ? { badge } : {}),
      ...(onReset !== undefined ? { onReset } : {}),
    }
  }

  const langOpts = languageOptions(copy)

  const toggleRow = (
    id: SettingsAction,
    label: string,
    key: BooleanSettingKey,
    extra: { readonly indent?: 0 | 1; readonly isLastChild?: boolean; readonly dimmed?: boolean } = {},
  ): SettingsRow => ({
    kind: "toggle",
    id,
    label,
    ...extra,
    value: settings[key],
    onToggle: () => updateSettings((draft) => { draft[key] = !draft[key] }),
  })

  const writeNum = (key: NumericGlobalKey, next: number) =>
    updateSettings((draft) => { draft[key] = next })

  const writeScoped = (field: Exclude<ModelOverrideField, "contextLimit">, next: number) =>
    isModelScope
      ? writeOverride(field, next)
      : updateSettings((draft) => { draft[field] = next })

  const parseSummaryPct = (raw: string): number | undefined => {
    const parsed = parseSummaryPercent(raw, activeWindow)
    return parsed !== undefined && parsed >= 1 && parsed <= maxSummaryPercent(activeWindow)
      ? parsed
      : undefined
  }

  const stepperRow = ({ field, preview, ...rest }: StepperSpec): SettingsRow => ({
    kind: "stepper",
    ...rest,
    ...(field !== undefined ? overrideProps(field) : {}),
    ...(preview !== undefined ? { preview } : {}),
  })

  const langSelectRow = (
    id: SettingsAction,
    label: string,
    value: LocaleSetting,
    onChange: (next: string) => Promise<void>,
  ): SettingsRow => ({
    kind: "select",
    id,
    label,
    value,
    display: languageLabel(value, copy),
    options: langOpts,
    onChange,
  })

  // 模型作用域独有的上下文上限行，置顶在「压缩」分页最上方。
  const modelLimitRows: readonly SettingsRow[] =
    scoped === undefined
      ? []
      : [
          {
            kind: "stepper",
            id: "contextLimit",
            label: copy.settings.limit,
            ...overrideProps("contextLimit"),
            display:
              scoped.contextLimit === "auto"
                ? copy.settings.limitAuto
                : formatTokens(scoped.contextLimit),
            ...(windowTokens !== undefined ? { preview: formatTokens(windowTokens) } : {}),
            initialEdit:
              scoped.contextLimit === "auto" ? "auto" : formatTokens(scoped.contextLimit),
            placeholder: "200k",
            onStep: (delta) => {
              if (scoped.contextLimit === "auto") {
                const target =
                  delta > 0
                    ? LIMIT_PRESETS[0]
                    : (LIMIT_PRESETS.at(-1) ?? LIMIT_PRESETS[0])
                return writeOverride("contextLimit", target)
              }
              if (delta < 0 && scoped.contextLimit <= LIMIT_PRESETS[0]) {
                return writeOverride("contextLimit", "auto")
              }
              return writeOverride(
                "contextLimit",
                stepInPresets(LIMIT_PRESETS, scoped.contextLimit, delta),
              )
            },
            parse: (raw) => {
              if (raw.trim().toLowerCase() === "auto") return -1
              return parseTokenCount(raw, MIN_CONTEXT_LIMIT, MAX_CONTEXT_LIMIT)
            },
            onCommit: (next) => writeOverride("contextLimit", next === -1 ? "auto" : next),
          },
        ]

  return {
    scoped,
    activeWindow,
    toggleRow,
    writeNum,
    writeScoped,
    parseSummaryPct,
    stepperRow,
    langSelectRow,
    modelLimitRows,
  }
}
