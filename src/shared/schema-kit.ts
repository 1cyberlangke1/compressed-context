/**
 * 设置声明工具包：单一事实源。
 *
 * 输入：各设置字段的键、默认值、范围与菜单元数据声明。
 * 输出：`SETTINGS_SPEC`（全部全局字段）与 `MODEL_OVERRIDE_SPEC`（可按模型覆盖字段），
 *       以及由此派生的默认值、宽容归一化、严格解析、JSON Schema 与按模型裁剪。
 * 预期：新增字段只在 spec 里声明一次，TS 类型、默认值、归一化、RPC schema 与
 *       设置菜单绑定都从这里派生；任何一处漏接（无处理器、键漂移）由契约测试拦截。
 *       本文件零运行时依赖，可被 TUI 打包产物直接引用。
 */

/** JSON Schema 节点：宽松记录形状，与宿主的 PortableDefinition 兼容（键值皆 unknown）。 */
export type JsonSchema = Readonly<Record<string, unknown>>

/** 上下文窗口上限：`auto` 复用模型原生窗口，数字表示自定义 token 数。 */
export type ContextLimit = "auto" | number

/** 设置字段种类；决定宽容归一化与严格解析的数值处理方式。 */
export type SettingKind = "boolean" | "int" | "percent" | "number" | "enum" | "contextLimit"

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

/** 输入：任意值 + 声明核心；输出：按种类判定原始形态是否合法（不取整、不迁移）。 */
function checkValid(def: SettingDefinition, value: unknown): boolean {
  switch (def.kind) {
    case "boolean":
      return typeof value === "boolean"
    case "int":
    case "percent":
    case "number":
      return typeof value === "number" && Number.isFinite(value) && inDeclaredRange(def, value)
    case "enum": {
      const values = def.values ?? []
      return typeof value === "string" && values.includes(value)
    }
    case "contextLimit":
      if (value === "auto") return true
      return (
        typeof value === "number" &&
        Number.isFinite(value) &&
        def.min !== undefined &&
        def.max !== undefined &&
        value >= def.min &&
        value <= def.max
      )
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
    case "contextLimit":
      return { anyOf: [{ type: "string", enum: ["auto"] }, { type: "number" }] }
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
  /** 输入：任意值；输出：宽容归一化值或 undefined。 */
  const normalizeOptional = (value: unknown): T | undefined => {
    const migrated = definition.migrate === undefined ? value : definition.migrate(value)
    switch (definition.kind) {
      case "boolean":
        return typeof migrated === "boolean" ? (migrated as T) : undefined
      case "int":
      case "percent":
      case "number": {
        const normalized = normalizeNumber(definition, migrated, false)
        return normalized === undefined ? undefined : (normalized as T)
      }
      case "enum": {
        const values = definition.values ?? []
        return typeof migrated === "string" && values.includes(migrated as T) ? (migrated as T) : undefined
      }
      case "contextLimit": {
        if (migrated === "auto") return "auto" as T
        if (typeof migrated === "number" && Number.isFinite(migrated)) {
          return definition.min !== undefined &&
            definition.max !== undefined &&
            migrated >= definition.min &&
            migrated <= definition.max
            ? (migrated as T)
            : undefined
        }
        return undefined
      }
    }
  }
  /** 输入：已存在的任意值；输出：严格解析值或 undefined（不跑迁移）。 */
  const parseStrict = (value: unknown): T | undefined => {
    switch (definition.kind) {
      case "boolean":
        return typeof value === "boolean" ? (value as T) : undefined
      case "int":
      case "percent":
      case "number": {
        const normalized = normalizeNumber(definition, value, true)
        return normalized === undefined ? undefined : (normalized as T)
      }
      case "enum": {
        const values = definition.values ?? []
        return typeof value === "string" && values.includes(value as T) ? (value as T) : undefined
      }
      case "contextLimit":
        return normalizeOptional(value)
    }
  }
  return Object.freeze({
    ...definition,
    normalizeOptional,
    normalizeOrDefault: (value: unknown): T => normalizeOptional(value) ?? definition.defaultValue,
    parseStrict,
    isValid: (value: unknown): boolean => checkValid(definition, value),
    jsonSchema: jsonSchemaOf(definition),
  })
}

/** 布尔字段声明的选项；见 `defineSetting` 的输入/输出/预期。 */
export interface BooleanSettingOptions<
  S extends boolean = false,
  A extends string | undefined = undefined,
> {
  readonly defaultValue: boolean
  readonly server?: S
  readonly modelOverride?: boolean
  readonly action?: A
  readonly group?: SettingsGroup
  readonly uiStateReason?: string
}

/**
 * 输入：键 + 布尔选项。
 * 输出：布尔 `SettingDef`。
 * 预期：宽容归一化只接受真布尔，其余回退默认；严格解析只接受真布尔，其余拒绝整份设置。
 */
export function defineBooleanSetting<
  K extends string,
  const S extends boolean = false,
  const A extends string | undefined = undefined,
>(key: K, options: BooleanSettingOptions<S, A>): SettingDef<K, boolean, S, A> {
  return defineSetting({
    key,
    kind: "boolean",
    defaultValue: options.defaultValue,
    server: options.server ?? (false as S),
    modelOverride: options.modelOverride ?? false,
    action: options.action as A,
    group: options.group,
    uiStateReason: options.uiStateReason,
    min: undefined,
    max: undefined,
    allowZero: false,
    rawRangeCheck: false,
    rounding: "round",
    values: undefined,
    migrate: undefined,
  })
}

/** 整数/百分比字段声明的选项；见 `defineSetting` 的输入/输出/预期。 */
export interface NumericSettingOptions<
  S extends boolean = false,
  A extends string | undefined = undefined,
> {
  readonly defaultValue: number
  readonly min: number
  readonly max: number
  readonly server?: S
  readonly modelOverride?: boolean
  readonly action?: A
  readonly group?: SettingsGroup
  readonly uiStateReason?: string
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

/**
 * 输入：键 + 整数选项。
 * 输出：整数 `SettingDef`（向下取整到整数）。
 * 预期：宽容归一化先取整再查范围；`rawRangeCheck` 的字段先查原始范围再取整。
 */
export function defineIntSetting<
  K extends string,
  const S extends boolean = false,
  const A extends string | undefined = undefined,
>(key: K, options: NumericSettingOptions<S, A>): NumericSettingDef<K, S, A> {
  return defineSetting({
    key,
    kind: "int",
    defaultValue: options.defaultValue,
    server: options.server ?? (false as S),
    modelOverride: options.modelOverride ?? false,
    action: options.action as A,
    group: options.group,
    uiStateReason: options.uiStateReason,
    min: options.min,
    max: options.max,
    allowZero: options.allowZero ?? false,
    rawRangeCheck: options.rawRangeCheck ?? false,
    rounding: "round",
    values: undefined,
    migrate: undefined,
  }) as NumericSettingDef<K, S, A>
}

/**
 * 输入：键 + 百分比选项。
 * 输出：百分比 `SettingDef`（保留一位小数）。
 * 预期：宽容归一化先按一位小数取整再查范围；严格解析先查原始范围再取整。
 */
export function definePercentSetting<
  K extends string,
  const S extends boolean = false,
  const A extends string | undefined = undefined,
>(key: K, options: NumericSettingOptions<S, A>): NumericSettingDef<K, S, A> {
  return defineSetting({
    key,
    kind: "percent",
    defaultValue: options.defaultValue,
    server: options.server ?? (false as S),
    modelOverride: options.modelOverride ?? false,
    action: options.action as A,
    group: options.group,
    uiStateReason: options.uiStateReason,
    min: options.min,
    max: options.max,
    allowZero: options.allowZero ?? false,
    rawRangeCheck: options.rawRangeCheck ?? false,
    rounding: "percent1",
    values: undefined,
    migrate: undefined,
  }) as NumericSettingDef<K, S, A>
}

/** 无界数字字段声明的选项（保留块数：不设上下限，宽容归一化原样保留，严格解析取整）。 */
export interface UnboundedNumberOptions<
  S extends boolean = false,
  A extends string | undefined = undefined,
> {
  readonly defaultValue: number
  readonly server?: S
  readonly modelOverride?: boolean
  readonly action?: A
  readonly group?: SettingsGroup
}

/**
 * 输入：键 + 无界数字选项。
 * 输出：无界数字 `SettingDef`。
 * 预期：宽容归一化只接受有限数字并原样保留；严格解析接受有限数字并取整。
 */
export function defineNumberSetting<
  K extends string,
  const S extends boolean = false,
  const A extends string | undefined = undefined,
>(key: K, options: UnboundedNumberOptions<S, A>): SettingDef<K, number, S, A> {
  return defineSetting({
    key,
    kind: "number",
    defaultValue: options.defaultValue,
    server: options.server ?? (false as S),
    modelOverride: options.modelOverride ?? false,
    action: options.action as A,
    group: options.group,
    uiStateReason: undefined,
    min: undefined,
    max: undefined,
    allowZero: false,
    rawRangeCheck: false,
    rounding: "identity",
    values: undefined,
    migrate: undefined,
  })
}

/** 枚举字段声明的选项；见 `defineSetting` 的输入/输出/预期。 */
export interface EnumSettingOptions<
  V extends readonly string[],
  S extends boolean = false,
  A extends string | undefined = undefined,
> {
  readonly defaultValue: V[number]
  readonly server?: S
  readonly modelOverride?: boolean
  readonly action?: A
  readonly group?: SettingsGroup
  readonly uiStateReason?: string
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

/**
 * 输入：键 + 合法值元组 + 枚举选项。
 * 输出：枚举 `SettingDef`。
 * 预期：合法值集合与值类型都来自元组，声明之外的值一律拒绝/回退。
 */
export function defineEnumSetting<
  K extends string,
  const V extends readonly string[],
  const S extends boolean = false,
  const A extends string | undefined = undefined,
>(key: K, values: V, options: EnumSettingOptions<V, S, A>): EnumSettingDef<K, V, S, A> {
  return defineSetting({
    key,
    kind: "enum",
    defaultValue: options.defaultValue,
    server: options.server ?? (false as S),
    modelOverride: options.modelOverride ?? false,
    action: options.action as A,
    group: options.group,
    uiStateReason: options.uiStateReason,
    min: undefined,
    max: undefined,
    allowZero: false,
    rawRangeCheck: false,
    rounding: "round",
    values,
    migrate: undefined,
  }) as EnumSettingDef<K, V, S, A>
}

/**
 * 输入：键 + 窗口上下限。
 * 输出：上下文上限 `SettingDef`（值类型 `"auto" | number`）。
 * 预期：文本形态（`"200k"`）经迁移钩子转成数字；数字形态不取整；窗外数字拒绝。
 */
export function defineContextLimitSetting<K extends string>(
  key: K,
  options: {
    readonly min: number
    readonly max: number
    readonly modelOverride?: boolean
  },
): SettingDef<K, ContextLimit, false> & { readonly min: number; readonly max: number } {
  const min = options.min
  const max = options.max
  return defineSetting<K, ContextLimit, false>({
    key,
    kind: "contextLimit",
    defaultValue: "auto",
    server: false,
    modelOverride: options.modelOverride ?? true,
    action: undefined,
    group: undefined,
    uiStateReason: undefined,
    min,
    max,
    allowZero: false,
    rawRangeCheck: false,
    rounding: "round",
    values: undefined,
    migrate: (value) =>
      typeof value === "string" && value !== "auto" ? (parseTokenText(value, min, max) ?? value) : value,
  }) as SettingDef<K, ContextLimit, false> & { readonly min: number; readonly max: number }
}

/**
 * 全部全局设置字段的单一声明表（不含按模型覆盖容器 `models` 与仅覆盖用的 `contextLimit`）。
 * 输入：无（模块常量）。
 * 输出：键 → 声明；键序即配置键序。
 * 预期：`server: true` 的字段构成服务端设置；带 `action` 的字段进设置菜单；
 *       带 `uiStateReason` 的字段只作本地 UI 状态，不进菜单。
 */
export const SETTINGS_SPEC = {
  enabled: defineBooleanSetting("enabled", {
    defaultValue: true,
    action: "show",
    group: "panel",
  }),
  expanded: defineBooleanSetting("expanded", {
    defaultValue: true,
    uiStateReason: "面板折叠态，仅控制侧栏展开/收起，不进设置菜单",
  }),
  locale: defineEnumSetting("locale", ["auto", "zh", "en"] as const, {
    defaultValue: "auto",
    action: "language",
    group: "panel",
  }),
  triggerPercent: defineIntSetting("triggerPercent", {
    defaultValue: 80,
    min: 60,
    max: 95,
    server: true,
    modelOverride: true,
    rawRangeCheck: true,
    action: "threshold",
    group: "compression",
  }),
  nudgeGrowthTokens: defineIntSetting("nudgeGrowthTokens", {
    defaultValue: 50_000,
    min: 1_000,
    max: 200_000,
    allowZero: true,
    server: true,
    modelOverride: true,
    action: "nudge",
    group: "compression",
  }),
  summaryBlockPercent: definePercentSetting("summaryBlockPercent", {
    defaultValue: 3,
    min: 1,
    max: 90,
    server: true,
    modelOverride: true,
    action: "blockPercent",
    group: "summary",
  }),
  summaryTotalPercent: definePercentSetting("summaryTotalPercent", {
    defaultValue: 10,
    min: 1,
    max: 90,
    server: true,
    modelOverride: true,
    action: "totalPercent",
    group: "summary",
  }),
  recentT1Blocks: defineNumberSetting("recentT1Blocks", {
    defaultValue: 2,
    server: true,
    modelOverride: true,
    action: "recentT1Blocks",
    group: "compression",
  }),
  summaryLanguage: defineEnumSetting("summaryLanguage", ["auto", "zh", "en"] as const, {
    defaultValue: "auto",
    server: true,
    action: "summaryLanguage",
    group: "summary",
  }),
  summaryFormat: defineEnumSetting("summaryFormat", ["json", "markdown", "babel"] as const, {
    defaultValue: "markdown",
    server: true,
    action: "summaryFormat",
    group: "summary",
  }),
  autoCompress: defineBooleanSetting("autoCompress", {
    defaultValue: true,
    server: true,
    action: "autoCompress",
    group: "compression",
  }),
  enableCompressTool: defineBooleanSetting("enableCompressTool", {
    defaultValue: true,
    server: true,
    action: "enableCompressTool",
    group: "compression",
  }),
  enableDecompressTool: defineBooleanSetting("enableDecompressTool", {
    defaultValue: true,
    server: true,
    action: "enableDecompressTool",
    group: "compression",
  }),
  enableCheckpointTreeTool: defineBooleanSetting("enableCheckpointTreeTool", {
    defaultValue: true,
    server: true,
    action: "enableCheckpointTreeTool",
    group: "compression",
  }),
  showTimeline: defineBooleanSetting("showTimeline", {
    defaultValue: false,
    server: true,
    action: "showTimeline",
    group: "summary",
  }),
  showBlockTokens: defineBooleanSetting("showBlockTokens", {
    defaultValue: false,
    server: true,
    action: "showBlockTokens",
    group: "summary",
  }),
  decompressInlineMax: defineIntSetting("decompressInlineMax", {
    defaultValue: 10_000,
    min: 1_000,
    max: 1_000_000,
    server: true,
    action: "decompressInlineMax",
    group: "compression",
  }),
  decompressTempCap: defineIntSetting("decompressTempCap", {
    defaultValue: 50,
    min: 1,
    max: 1_000,
    server: true,
    action: "decompressTempCap",
    group: "compression",
  }),
  decompressTempMaxAgeHours: defineIntSetting("decompressTempMaxAgeHours", {
    defaultValue: 24,
    min: 1,
    max: 720,
    server: true,
    action: "decompressTempMaxAgeHours",
    group: "compression",
  }),
  decompressShowTokens: defineBooleanSetting("decompressShowTokens", {
    defaultValue: true,
    server: true,
    action: "decompressShowTokens",
    group: "compression",
  }),
  cacheDropsEnabled: defineBooleanSetting("cacheDropsEnabled", {
    defaultValue: false,
    server: true,
    action: "cacheDropsEnabled",
    group: "panel",
  }),
  cacheDropsThreshold: defineIntSetting("cacheDropsThreshold", {
    defaultValue: 10,
    min: 1,
    max: 100,
    server: true,
    action: "cacheDropsThreshold",
    group: "panel",
  }),
  cacheDropsMaxRecords: defineIntSetting("cacheDropsMaxRecords", {
    defaultValue: 100,
    min: 1,
    max: 1_000,
    server: true,
    action: "cacheDropsMaxRecords",
    group: "panel",
  }),
  cacheDropsIgnoreAppend: defineBooleanSetting("cacheDropsIgnoreAppend", {
    defaultValue: false,
    server: true,
    action: "cacheDropsIgnoreAppend",
    group: "panel",
  }),
  cacheExpanded: defineBooleanSetting("cacheExpanded", {
    defaultValue: true,
    uiStateReason: "缓存记录区折叠态，仅控制侧栏该区展开/收起，不进设置菜单",
  }),
  showCacheChart: defineBooleanSetting("showCacheChart", {
    defaultValue: true,
    action: "showCacheChart",
    group: "panel",
  }),
  cacheChartExpanded: defineBooleanSetting("cacheChartExpanded", {
    defaultValue: true,
    uiStateReason: "缓存折线图折叠态，仅控制侧栏该区展开/收起，不进设置菜单",
  }),
  showCacheLog: defineBooleanSetting("showCacheLog", {
    defaultValue: false,
    action: "showCacheLog",
    group: "panel",
  }),
  cacheLogExpanded: defineBooleanSetting("cacheLogExpanded", {
    defaultValue: false,
    uiStateReason: "缓存日志折叠态，仅控制侧栏该区展开/收起，不进设置菜单",
  }),
  showSummaries: defineBooleanSetting("showSummaries", {
    defaultValue: true,
    action: "showSummaries",
    group: "panel",
  }),
  summariesExpanded: defineBooleanSetting("summariesExpanded", {
    defaultValue: true,
    uiStateReason: "摘要区折叠态，仅控制侧栏该区展开/收起，不进设置菜单",
  }),
  cacheDropsExpanded: defineBooleanSetting("cacheDropsExpanded", {
    defaultValue: true,
    uiStateReason: "缓存突变区折叠态，仅控制侧栏该区展开/收起，不进设置菜单",
  }),
  showCacheDrops: defineBooleanSetting("showCacheDrops", {
    defaultValue: true,
    action: "showCacheDrops",
    group: "panel",
  }),
  nativeCompactionPromptDismissed: defineBooleanSetting("nativeCompactionPromptDismissed", {
    defaultValue: false,
    uiStateReason: "已关闭原生压缩提醒的一次性本地状态，关闭后不再弹出提示，不进设置菜单",
  }),
} as const

/**
 * 仅供按模型覆盖使用的窗口上限声明；可从全局设置的同名字段取用覆盖声明的地方直接引用 `SETTINGS_SPEC`。
 * 输入：无（模块常量）。
 * 输出：`contextLimit` 声明。
 * 预期：全局设置没有此字段，未覆盖时回落默认 `"auto"`。
 */
export const CONTEXT_LIMIT_SETTING = defineContextLimitSetting("contextLimit", {
  min: 50_000,
  max: 10_000_000,
  modelOverride: true,
})

/**
 * 可按模型覆盖的字段声明表。
 * 输入：无（模块常量）。
 * 输出：键 → 声明（`contextLimit` 在首位，与面板展示顺序一致）。
 * 预期：只放 token 相关字段；界面与行为项不可覆盖，在此漏登记即被契约测试拦截。
 */
export const MODEL_OVERRIDE_SPEC = {
  contextLimit: CONTEXT_LIMIT_SETTING,
  triggerPercent: SETTINGS_SPEC.triggerPercent,
  nudgeGrowthTokens: SETTINGS_SPEC.nudgeGrowthTokens,
  summaryBlockPercent: SETTINGS_SPEC.summaryBlockPercent,
  summaryTotalPercent: SETTINGS_SPEC.summaryTotalPercent,
  recentT1Blocks: SETTINGS_SPEC.recentT1Blocks,
} as const

/** 可按模型覆盖的字段键类型（由声明表派生）。 */
export type ModelOverrideField = keyof typeof MODEL_OVERRIDE_SPEC

/** 可按模型覆盖的字段声明表类型（由声明表派生）。 */
export type ModelOverrideSpec = typeof MODEL_OVERRIDE_SPEC

/** 可按模型覆盖的字段键列表（由声明表派生，与声明表严格同序）。 */
export const MODEL_OVERRIDE_FIELDS: readonly ModelOverrideField[] = Object.keys(
  MODEL_OVERRIDE_SPEC,
) as readonly ModelOverrideField[]

/** 服务端字段声明表类型：从全表按 `server` 过滤派生。 */
export type ServerSettingsSpec = {
  [K in keyof typeof SETTINGS_SPEC as (typeof SETTINGS_SPEC)[K] extends { readonly server: true } ? K : never]: (
    typeof SETTINGS_SPEC
  )[K]
}

/** 输入：全表；输出：只含 `server: true` 字段的声明表。预期：与全表逐项同引用，新增服务端字段只改声明里的 server 标记。 */
function buildServerSpec(): ServerSettingsSpec {
  const picked: Record<string, AnySettingDef> = {}
  for (const [key, def] of Object.entries(SETTINGS_SPEC)) {
    if (def.server) picked[key] = def
  }
  return picked as ServerSettingsSpec
}

/** 服务端执行的字段声明表（`CompressionSettings` 的唯一来源）。 */
export const SERVER_SETTINGS_SPEC: ServerSettingsSpec = buildServerSpec()

/** 输入：声明表；输出：`键 → 声明` 条目数组。预期：条目值统一按宽松声明视图读取，键序与声明一致。 */
function specEntries(spec: SettingsSpecRecord): readonly (readonly [string, AnySettingDef])[] {
  return Object.entries(spec)
}

/**
 * 输入：声明表。
 * 输出：各字段默认值组成的完整对象。
 * 预期：所有回退值只出现在声明里，调用方不再另写一份默认表。
 */
export function settingsDefaults<S extends SettingsSpecRecord>(spec: S): SpecValues<S> {
  const out: Record<string, unknown> = {}
  for (const [key, def] of specEntries(spec)) {
    out[key] = def.defaultValue
  }
  return out as SpecValues<S>
}

/**
 * 输入：声明表 + 任意设置记录（可能来自旧版本、缺字段或类型不对）。
 * 输出：补齐后的完整合法对象。
 * 预期：逐字段走声明的宽容归一化（含迁移钩子），非法值回退声明默认值，绝不抛错。
 */
export function normalizeRecord<S extends SettingsSpecRecord>(
  spec: S,
  value: Readonly<Record<string, unknown>>,
): SpecValues<S> {
  const out: Record<string, unknown> = {}
  for (const [key, def] of specEntries(spec)) {
    out[key] = def.normalizeOrDefault(value[key])
  }
  return out as SpecValues<S>
}

/**
 * 输入：声明表 + 单条覆盖记录。
 * 输出：只保留合法字段的部分对象。
 * 预期：非法/未设置字段不落键，全部非法时为空对象，由调用方决定是否丢弃整条。
 */
export function normalizeOptionalRecord<S extends SettingsSpecRecord>(
  spec: S,
  value: Readonly<Record<string, unknown>>,
): Partial<SpecValues<S>> {
  const out: Record<string, unknown> = {}
  for (const [key, def] of specEntries(spec)) {
    const normalized = def.normalizeOptional(value[key])
    if (normalized !== undefined) out[key] = normalized
  }
  return out as Partial<SpecValues<S>>
}

/**
 * 输入：声明表 + 记录 + 必填键列表。
 * 输出：严格解析后的完整对象；任一字段非法或必填缺失时返回 undefined。
 * 预期：缺少可选字段时取默认值；已存在字段走声明的严格解析（原始范围优先、不跑迁移）。
 */
export function parseStrictRecord<S extends SettingsSpecRecord>(
  spec: S,
  value: Readonly<Record<string, unknown>>,
  required: readonly (keyof S & string)[] = [],
): SpecValues<S> | undefined {
  const requiredSet: ReadonlySet<string> = new Set(required)
  const out: Record<string, unknown> = {}
  for (const [key, def] of specEntries(spec)) {
    const raw = value[key]
    if (raw === undefined) {
      if (requiredSet.has(key)) return undefined
      out[key] = def.defaultValue
      continue
    }
    const parsed = def.parseStrict(raw)
    if (parsed === undefined) return undefined
    out[key] = parsed
  }
  return out as SpecValues<S>
}

/**
 * 输入：覆盖声明表 + 一条覆盖 + 合并后的基线（不含该条覆盖的生效值）。
 * 输出：只保留与基线不同的字段；没有差异返回 undefined。
 * 预期：保存时只落真正的差异，整条等于继承值时由调用方整条删除。
 */
export function pruneRecord<S extends SettingsSpecRecord>(
  spec: S,
  override: Partial<SpecValues<S>>,
  base: Readonly<Record<string, unknown>>,
): Partial<SpecValues<S>> | undefined {
  const out: Record<string, unknown> = {}
  for (const [key] of specEntries(spec)) {
    const candidate = (override as Record<string, unknown>)[key]
    if (candidate !== undefined && candidate !== base[key]) out[key] = candidate
  }
  return Object.keys(out).length === 0 ? undefined : (out as Partial<SpecValues<S>>)
}

/**
 * 输入：声明表。
 * 输出：`键 → JSON Schema 节点` 映射。
 * 预期：RPC 的 Settings 属性表由此派生，声明里没有的键绝不进 schema（不存在全局 `contextLimit` 这类漂移）。
 */
export function settingsPropertiesJson(spec: SettingsSpecRecord): Record<string, JsonSchema> {
  const out: Record<string, JsonSchema> = {}
  for (const [key, def] of specEntries(spec)) {
    out[key] = def.jsonSchema
  }
  return out
}
