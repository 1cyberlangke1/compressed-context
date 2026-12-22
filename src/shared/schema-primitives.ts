/**
 * 设置声明基础原语：类型定义、数值归一化、严格解析与字段声明构造器。
 *
 * 输入：各字段的键值、默认值、范围、枚举与迁移钩子。
 * 输出：可复用的 `SettingDef` 构造器与基础类型，供 `schema-kit.ts` 声明 `SETTINGS_SPEC`。
 * 预期：零运行时依赖，供 TUI 打包产物与服务端共用。
 */

/** JSON Schema 节点：宽松记录形状，与宿主的 PortableDefinition 兼容（键值皆 unknown）。 */
export type JsonSchema = Readonly<Record<string, unknown>>

/** 上下文窗口上限：`auto` 复用模型原生窗口，数字表示自定义 token 数。 */
export type ContextLimit = "auto" | number

/** 设置字段种类；决定宽容归一化与严格解析的数值处理方式。 */
export type SettingKind = "boolean" | "int" | "percent" | "number" | "enum" | "string" | "contextLimit"

/** 数值取整方式：整数、保留一位小数的百分比、或原样保留。 */
export type SettingRounding = "round" | "percent1" | "identity"

/** 设置面板三大功能域分页（单一事实源，供 schema 与 TUI 共用）。 */
export const SETTINGS_GROUPS = ["compression", "summary", "panel"] as const

/** 设置面板分页标识。 */
export type SettingsGroup = (typeof SETTINGS_GROUPS)[number]

/**
 * 一条设置声明（`defineSetting` 的入参完整形）。
 * 输入：声明方填写的字段级配置。
 * 输出：`SettingDef`。
 * 预期：迁移钩子 `migrate` 在归一化前先跑（例如把 `"200k"` 变成数字），
 *       严格解析不跑迁移、仍拒绝原始文本形态；`A` 保留字面量动作名以实现 TUI 编译期穷举。
 */
export interface SettingDefinition<
  K extends string = string,
  T = unknown,
  S extends boolean = boolean,
  A extends string | undefined = string | undefined,
> {
  readonly key: K
  readonly kind: SettingKind
  readonly defaultValue: T
  /** 是否属于服务端执行的压缩设置（进 `CompressionSettings` 与服务端严格解析）。 */
  readonly server: S
  readonly modelOverride: boolean
  /** 设置菜单动作名；无菜单入口的字段为 undefined。 */
  readonly action: A
  /** 设置菜单功能域分页，与 TUI 分页树对账。 */
  readonly group: SettingsGroup | undefined
  /** 无菜单入口时的原因（纯 UI 状态）；有菜单入口时为 undefined。 */
  readonly uiStateReason: string | undefined
  /** 数值下限；非数值字段为 undefined。 */
  readonly min: number | undefined
  /** 数值上限；非数值字段为 undefined。 */
  readonly max: number | undefined
  /** 是否允许 0 作为合法值（0 表示关闭，如提醒间隔）。 */
  readonly allowZero: boolean
  /** 宽容归一化先查原始值范围再取整（触发百分比的既有语义：59.9 与 95.4 都回退默认）。 */
  readonly rawRangeCheck: boolean
  readonly rounding: SettingRounding
  /** 枚举字段的合法值集合；非枚举字段为 undefined。 */
  readonly values: readonly T[] | undefined
  readonly migrate: ((value: unknown) => unknown) | undefined
  /** 字符串字段的自定义归一化/校验器（返回归一化字符串，非法返回 undefined）。 */
  readonly normalizeString: ((value: string) => string | undefined) | undefined
}

/** 一条已声明的设置：配置 + 由声明派生的归一化/严格解析/守卫/JSON Schema。 */
export interface SettingDef<
  K extends string = string,
  T = unknown,
  S extends boolean = boolean,
  A extends string | undefined = string | undefined,
> extends SettingDefinition<K, T, S, A> {
  /** 输入：任意值；输出：合法归一化值，非法/未设置时 undefined（迁移钩子先行）。 */
  readonly normalizeOptional: (value: unknown) => T | undefined
  /** 输入：任意值；输出：归一化值，非法时回退声明的默认值。 */
  readonly normalizeOrDefault: (value: unknown) => T
  /** 输入：已存在（非 undefined）的任意值；输出：严格解析值，越界/类型不对时 undefined。 */
  readonly parseStrict: (value: unknown) => T | undefined
  /** 输入：任意值；输出：原始形态是否合法（数字不取整、不跑迁移）。 */
  readonly isValid: (value: unknown) => boolean
  /** 输出：本字段的 JSON Schema 节点。 */
  readonly jsonSchema: JsonSchema
}

/** 声明记录的宽松视图：所有字段声明的公共形状。 */
export type AnySettingDef = SettingDef

/** 声明记录类型：键到声明的映射。 */
export type SettingsSpecRecord = Readonly<Record<string, AnySettingDef>>

/** 从一条声明提取其值类型。 */
export type DefValue<D> = D extends { readonly defaultValue: infer T } ? T : never

/** 从声明记录派生值对象类型：键不变，值取各声明的默认类型（声明表的 readonly 不传播到值对象）。 */
export type SpecValues<S> = { -readonly [K in keyof S]: DefValue<S[K]> }

/** 从声明记录派生服务端字段子集：只保留 `server: true` 的键（声明表的 readonly 不传播到值对象）。 */
export type ServerSpecValues<S> = {
  -readonly [K in keyof S as S[K] extends { readonly server: true } ? K : never]: DefValue<S[K]>
}

/**
 * 输入：token 文本（支持 `200k` / `1.5m` / 纯数字）+ 闭区间。
 * 输出：token 数；非法或越界返回 undefined。
 * 预期：大小写不敏感；本函数是文本形态 token 的唯一解析点（`contextLimit` 的迁移与输入框共用）。
 */
export function parseTokenText(text: string, min: number, max: number): number | undefined {
  const match = /^(\d+(?:\.\d+)?)\s*([km])?$/i.exec(text.trim())
  if (match === null) return undefined
  const value = Number(match[1])
  if (!Number.isFinite(value) || value <= 0) return undefined
  const unit = match[2]?.toLowerCase()
  const multiplier = unit === "k" ? 1_000 : unit === "m" ? 1_000_000 : 1
  const tokens = Math.round(value * multiplier)
  if (tokens < min || tokens > max) return undefined
  return tokens
}

/** 输入：声明配置的核心部分（不含派生函数）；输出：按种类计算取整后的数字。 */
function applyRounding(rounding: SettingRounding, value: number): number {
  if (rounding === "identity") return value
  if (rounding === "percent1") return Math.round(value * 10) / 10
  return Math.round(value)
}

/** 输入：原始数值 + 声明；输出：是否落在范围内（allowZero 时 0 恒合法）。 */
function inDeclaredRange(def: SettingDefinition, value: number): boolean {
  if (def.allowZero && value === 0) return true
  if (def.min !== undefined && value < def.min) return false
  if (def.max !== undefined && value > def.max) return false
  return true
}

/**
 * 输入：数值声明的核心部分 + 原始值 + 是否严格模式。
 * 输出：归一化数字；类型不符或越界返回 undefined。
 * 预期：严格模式先查原始范围再取整（小数越界拒绝，如 200000.4）；宽容模式默认先取整再查范围，
 *       声明 `rawRangeCheck` 的字段（triggerPercent）宽容模式同样先查原始范围，保持既有回退语义。
 */
function normalizeNumber(def: SettingDefinition, value: unknown, strict: boolean): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  if (strict || def.rawRangeCheck) {
    if (!inDeclaredRange(def, value)) return undefined
    if (def.kind === "number" && strict) return Math.round(value)
    return applyRounding(def.rounding, value)
  }
  const rounded = applyRounding(def.rounding, value)
  if (!inDeclaredRange(def, rounded)) return undefined
  return rounded
}

/** 输入：声明核心 + 任意值；输出：是否为落在闭区间内的有限数字（用于 contextLimit）。 */
function isValidContextLimitNumber(def: SettingDefinition, value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    def.min !== undefined &&
    def.max !== undefined &&
    value >= def.min &&
    value <= def.max
  )
}

/** 输入：任意值 + 声明核心；输出：按种类判定原始形态是否合法（不取整、不迁移）。 */
function checkValid(def: SettingDefinition, value: unknown): boolean {
  switch (def.kind) {
    case "boolean":
      return typeof value === "boolean"
    case "int":
    case "percent":
    case "number":
      return typeof value === "number" && Number.isFinite(value) && inDeclaredRange(def, value)
    case "enum":
      return typeof value === "string" && (def.values ?? []).includes(value)
    case "string":
      if (typeof value !== "string") return false
      return def.normalizeString === undefined ? true : def.normalizeString(value) === value
    case "contextLimit":
      return value === "auto" || isValidContextLimitNumber(def, value)
  }
}

/** 输入：声明核心；输出：该字段的 JSON Schema 节点。 */
function jsonSchemaOf(def: SettingDefinition): JsonSchema {
  switch (def.kind) {
    case "boolean":
      return { type: "boolean" }
    case "int":
    case "percent":
    case "number":
      return { type: "number" }
    case "enum":
      return { type: "string", enum: [...(def.values ?? [])] }
    case "string":
      return { type: "string" }
    case "contextLimit":
      return { anyOf: [{ type: "string", enum: ["auto"] }, { type: "number" }] }
  }
}

function normalizeByKind<T>(
  definition: SettingDefinition<string, T>,
  value: unknown,
  strict: boolean,
): T | undefined {
  switch (definition.kind) {
    case "boolean":
      return typeof value === "boolean" ? (value as T) : undefined
    case "int":
    case "percent":
    case "number": {
      const normalized = normalizeNumber(definition, value, strict)
      return normalized === undefined ? undefined : (normalized as T)
    }
    case "enum":
      return typeof value === "string" && (definition.values ?? []).includes(value as T) ? (value as T) : undefined
    case "string": {
      if (typeof value !== "string") return undefined
      if (definition.normalizeString === undefined) return value as T
      const normalized = definition.normalizeString(value)
      if (normalized === undefined) return undefined
      if (strict && normalized !== value) return undefined
      return normalized as T
    }
    case "contextLimit":
      return value === "auto" ? ("auto" as T) : isValidContextLimitNumber(definition, value) ? (value as T) : undefined
  }
}

/**
 * 输入：字段声明（`SettingDefinition`）。
 * 输出：冻结的 `SettingDef`（声明 + 派生函数）。
 * 预期：宽容归一化先跑迁移钩子再按种类合法化；严格解析不跑迁移、原始范围优先；
 *       同一条声明同时服务默认值、归一化、严格解析、守卫与 RPC schema，不再各写一份。
 */
export function defineSetting<
  K extends string,
  T,
  const S extends boolean,
  const A extends string | undefined = undefined,
>(definition: SettingDefinition<K, T, S, A>): SettingDef<K, T, S, A> {
  const normalizeOptional = (value: unknown): T | undefined =>
    normalizeByKind(definition, definition.migrate === undefined ? value : definition.migrate(value), false)
  const parseStrict = (value: unknown): T | undefined =>
    definition.kind === "contextLimit" ? normalizeOptional(value) : normalizeByKind(definition, value, true)
  return Object.freeze({
    ...definition,
    normalizeOptional,
    normalizeOrDefault: (value: unknown): T => normalizeOptional(value) ?? definition.defaultValue,
    parseStrict,
    isValid: (value: unknown): boolean => checkValid(definition, value),
    jsonSchema: jsonSchemaOf(definition),
  })
}

interface BaseSettingOptions<
  S extends boolean = false,
  A extends string | undefined = undefined,
> {
  readonly server?: S
  readonly modelOverride?: boolean
  readonly action?: A
  readonly group?: SettingsGroup
  readonly uiStateReason?: string
}

/** 布尔字段声明的选项；见 `defineSetting` 的输入/输出/预期。 */
export interface BooleanSettingOptions<
  S extends boolean = false,
  A extends string | undefined = undefined,
> extends BaseSettingOptions<S, A> {
  readonly defaultValue: boolean
}

/** 整数/百分比字段声明的选项；见 `defineSetting` 的输入/输出/预期。 */
export interface NumericSettingOptions<
  S extends boolean = false,
  A extends string | undefined = undefined,
> extends BaseSettingOptions<S, A> {
  readonly defaultValue: number
  readonly min: number
  readonly max: number
  readonly allowZero?: boolean
  readonly rawRangeCheck?: boolean
}

/** 整数值声明的结果形状：上下限收窄为必有数字，供默认值模块直接引用。 */
export type NumericSettingDef<
  K extends string,
  S extends boolean,
  A extends string | undefined = undefined,
> = SettingDef<K, number, S, A> & {
  readonly min: number
  readonly max: number
}

/** 无界数字字段声明的选项（保留块数：不设上下限，宽容归一化原样保留，严格解析取整）。 */
export interface UnboundedNumberOptions<
  S extends boolean = false,
  A extends string | undefined = undefined,
> extends BaseSettingOptions<S, A> {
  readonly defaultValue: number
}

/** 枚举字段声明的选项；见 `defineSetting` 的输入/输出/预期。 */
export interface EnumSettingOptions<
  V extends readonly string[],
  S extends boolean = false,
  A extends string | undefined = undefined,
> extends BaseSettingOptions<S, A> {
  readonly defaultValue: V[number]
}

/** 枚举声明的结果形状：合法值集合收窄为声明的元组，供语言/格式枚举直接引用。 */
export type EnumSettingDef<
  K extends string,
  V extends readonly string[],
  S extends boolean,
  A extends string | undefined = undefined,
> = SettingDef<K, V[number], S, A> & {
  readonly values: V
}

/** 字符串字段声明的选项；见 `defineSetting` 的输入/输出/预期。 */
export interface StringSettingOptions<
  S extends boolean = false,
  A extends string | undefined = undefined,
> extends BaseSettingOptions<S, A> {
  readonly defaultValue: string
  readonly normalize?: (value: string) => string | undefined
}

function createSetting<
  K extends string,
  T,
  const S extends boolean,
  const A extends string | undefined = undefined,
>(
  key: K,
  kind: SettingKind,
  defaultValue: T,
  options: BaseSettingOptions<S, A>,
  extra: Partial<Pick<SettingDefinition<K, T, S, A>, "min" | "max" | "allowZero" | "rawRangeCheck" | "rounding" | "values" | "migrate" | "normalizeString">> = {},
): SettingDef<K, T, S, A> {
  return defineSetting({
    key,
    kind,
    defaultValue,
    server: options.server ?? (false as S),
    modelOverride: options.modelOverride ?? false,
    action: options.action as A,
    group: options.group,
    uiStateReason: options.uiStateReason,
    min: extra.min,
    max: extra.max,
    allowZero: extra.allowZero ?? false,
    rawRangeCheck: extra.rawRangeCheck ?? false,
    rounding: extra.rounding ?? "round",
    values: extra.values,
    migrate: extra.migrate,
    normalizeString: extra.normalizeString,
  })
}

export function defineBooleanSetting<
  K extends string,
  const S extends boolean = false,
  const A extends string | undefined = undefined,
>(key: K, options: BooleanSettingOptions<S, A>): SettingDef<K, boolean, S, A> {
  return createSetting(key, "boolean", options.defaultValue, options)
}

export function defineIntSetting<
  K extends string,
  const S extends boolean = false,
  const A extends string | undefined = undefined,
>(key: K, options: NumericSettingOptions<S, A>): NumericSettingDef<K, S, A> {
  return createSetting(key, "int", options.defaultValue, options, {
    min: options.min,
    max: options.max,
    allowZero: options.allowZero ?? false,
    rawRangeCheck: options.rawRangeCheck ?? false,
    rounding: "round",
  }) as NumericSettingDef<K, S, A>
}

export function definePercentSetting<
  K extends string,
  const S extends boolean = false,
  const A extends string | undefined = undefined,
>(key: K, options: NumericSettingOptions<S, A>): NumericSettingDef<K, S, A> {
  return createSetting(key, "percent", options.defaultValue, options, {
    min: options.min,
    max: options.max,
    allowZero: options.allowZero ?? false,
    rawRangeCheck: options.rawRangeCheck ?? false,
    rounding: "percent1",
  }) as NumericSettingDef<K, S, A>
}

export function defineNumberSetting<
  K extends string,
  const S extends boolean = false,
  const A extends string | undefined = undefined,
>(key: K, options: UnboundedNumberOptions<S, A>): SettingDef<K, number, S, A> {
  return createSetting(key, "number", options.defaultValue, options, { rounding: "identity" })
}

export function defineEnumSetting<
  K extends string,
  const V extends readonly string[],
  const S extends boolean = false,
  const A extends string | undefined = undefined,
>(key: K, values: V, options: EnumSettingOptions<V, S, A>): EnumSettingDef<K, V, S, A> {
  return createSetting(key, "enum", options.defaultValue, options, { values }) as EnumSettingDef<K, V, S, A>
}

export function defineStringSetting<
  K extends string,
  const S extends boolean = false,
  const A extends string | undefined = undefined,
>(key: K, options: StringSettingOptions<S, A>): SettingDef<K, string, S, A> {
  return createSetting(key, "string", options.defaultValue, options, {
    ...(options.normalize === undefined ? {} : { normalizeString: options.normalize }),
  })
}

export function defineContextLimitSetting<K extends string>(
  key: K,
  options: {
    readonly min: number
    readonly max: number
    readonly modelOverride?: boolean
  },
): SettingDef<K, ContextLimit, false> & { readonly min: number; readonly max: number } {
  const { min, max } = options
  return createSetting<K, ContextLimit, false>(
    key,
    "contextLimit",
    "auto",
    { modelOverride: options.modelOverride ?? true },
    {
      min,
      max,
      migrate: (value) =>
        typeof value === "string" && value !== "auto" ? (parseTokenText(value, min, max) ?? value) : value,
    },
  ) as SettingDef<K, ContextLimit, false> & { readonly min: number; readonly max: number }
}
