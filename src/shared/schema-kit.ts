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

import {
  type AnySettingDef,
  type JsonSchema,
  type SettingsSpecRecord,
  type SpecValues,
  defineBooleanSetting,
  defineContextLimitSetting,
  defineEnumSetting,
  defineIntSetting,
  defineNumberSetting,
  definePercentSetting,
  defineStringSetting,
} from "./schema-primitives.ts"

/** 语义向量模型下载源预设模式。 */
export const SEMANTIC_ENDPOINT_MODES = ["auto", "huggingface", "hf-mirror", "custom"] as const
export type SemanticEndpointMode = (typeof SEMANTIC_ENDPOINT_MODES)[number]

/** 归一化自定义模型下载镜像 URL（允许空串表示未设置；非空必须为无凭据无查询串的 http(s):// 地址）。 */
export function normalizeSemanticEndpointUrl(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ""
  if (/\s/.test(trimmed) || trimmed.length > 512) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined
    if (parsed.username.length > 0 || parsed.password.length > 0) return undefined
    if (parsed.search.length > 0 || parsed.hash.length > 0 || trimmed.includes("?") || trimmed.includes("#")) return undefined
    return trimmed.replace(/\/+$/, "")
  } catch {
    return undefined
  }
}

export {
  SETTINGS_GROUPS,
  parseTokenText,
  type AnySettingDef,
  type ContextLimit,
  type DefValue,
  type JsonSchema,
  type ServerSpecValues,
  type SettingsGroup,
  type SpecValues,
} from "./schema-primitives.ts"

/**
 * 全部全局设置字段的单一声明表（不含按模型覆盖容器 `models` 与仅覆盖用的 `contextLimit`）。
 * 输入：无（模块常量）。
 * 输出：键 → 声明；键序即配置键序。
 * 预期：`server: true` 的字段构成服务端设置；带 `action` 的字段进设置菜单；
 *       带 `uiStateReason` 的字段只作本地 UI 状态，不进菜单。
 */
export const SETTINGS_SPEC = {
  enabled: defineBooleanSetting("enabled", {
    defaultValue: true, action: "show", group: "panel",
  }),
  expanded: defineBooleanSetting("expanded", {
    defaultValue: true, uiStateReason: "面板折叠态，仅控制侧栏展开/收起，不进设置菜单",
  }),
  locale: defineEnumSetting("locale", ["auto", "zh", "en"] as const, {
    defaultValue: "auto", action: "language", group: "panel",
  }),
  triggerPercent: defineIntSetting("triggerPercent", {
    defaultValue: 80, min: 60, max: 95, server: true, modelOverride: true, rawRangeCheck: true,
    action: "threshold", group: "compression",
  }),
  nudgeGrowthTokens: defineIntSetting("nudgeGrowthTokens", {
    defaultValue: 50_000, min: 1_000, max: 200_000, allowZero: true, server: true, modelOverride: true,
    action: "nudge", group: "compression",
  }),
  summaryBlockPercent: definePercentSetting("summaryBlockPercent", {
    defaultValue: 3, min: 1, max: 90, server: true, modelOverride: true, action: "blockPercent", group: "summary",
  }),
  summaryTotalPercent: definePercentSetting("summaryTotalPercent", {
    defaultValue: 10, min: 1, max: 90, server: true, modelOverride: true, action: "totalPercent", group: "summary",
  }),
  recentT1Blocks: defineNumberSetting("recentT1Blocks", {
    defaultValue: 2, server: true, modelOverride: true,
    action: "recentT1Blocks", group: "compression",
  }),
  summaryLanguage: defineEnumSetting("summaryLanguage", ["auto", "zh", "en"] as const, {
    defaultValue: "auto", server: true, action: "summaryLanguage", group: "summary",
  }),
  summaryFormat: defineEnumSetting("summaryFormat", ["json", "markdown", "babel"] as const, {
    defaultValue: "markdown", server: true, action: "summaryFormat", group: "summary",
  }),
  autoCompress: defineBooleanSetting("autoCompress", {
    defaultValue: true, server: true, action: "autoCompress", group: "compression",
  }),
  enableCompressTool: defineBooleanSetting("enableCompressTool", {
    defaultValue: true, server: true, action: "enableCompressTool", group: "compression",
  }),
  enableSearchContextTool: defineBooleanSetting("enableSearchContextTool", {
    defaultValue: true, server: true, action: "enableSearchContextTool", group: "compression",
  }),
  searchSemanticEnabled: defineBooleanSetting("searchSemanticEnabled", {
    defaultValue: false, server: true, action: "searchSemanticEnabled", group: "compression",
  }),
  searchSemanticEndpointMode: defineEnumSetting("searchSemanticEndpointMode", SEMANTIC_ENDPOINT_MODES, {
    defaultValue: "auto", server: true, action: "searchSemanticEndpointMode", group: "compression",
  }),
  searchSemanticEndpointUrl: defineStringSetting("searchSemanticEndpointUrl", {
    defaultValue: "", server: true, action: "searchSemanticEndpointUrl", group: "compression",
    normalize: normalizeSemanticEndpointUrl,
  }),
  searchDefaultSort: defineEnumSetting("searchDefaultSort", ["newest", "relevance"] as const, {
    defaultValue: "newest", server: true, action: "searchDefaultSort", group: "compression",
  }),
  showTimeline: defineBooleanSetting("showTimeline", {
    defaultValue: false, server: true, action: "showTimeline", group: "summary",
  }),
  showBlockTokens: defineBooleanSetting("showBlockTokens", {
    defaultValue: false, server: true, action: "showBlockTokens", group: "summary",
  }),
  decompressInlineMax: defineIntSetting("decompressInlineMax", {
    defaultValue: 10_000, min: 1_000, max: 1_000_000, server: true, action: "decompressInlineMax", group: "compression",
  }),
  decompressTempCap: defineIntSetting("decompressTempCap", {
    defaultValue: 50, min: 1, max: 1_000, server: true, action: "decompressTempCap", group: "compression",
  }),
  decompressTempMaxAgeHours: defineIntSetting("decompressTempMaxAgeHours", {
    defaultValue: 24, min: 1, max: 720, server: true, action: "decompressTempMaxAgeHours", group: "compression",
  }),
  decompressShowTokens: defineBooleanSetting("decompressShowTokens", {
    defaultValue: true, server: true, action: "decompressShowTokens", group: "compression",
  }),
  cacheDropsEnabled: defineBooleanSetting("cacheDropsEnabled", {
    defaultValue: false, server: true, action: "cacheDropsEnabled", group: "panel",
  }),
  cacheDropsThreshold: defineIntSetting("cacheDropsThreshold", {
    defaultValue: 10, min: 1, max: 100, server: true, action: "cacheDropsThreshold", group: "panel",
  }),
  cacheDropsMaxRecords: defineIntSetting("cacheDropsMaxRecords", {
    defaultValue: 100, min: 1, max: 1_000, server: true, action: "cacheDropsMaxRecords", group: "panel",
  }),
  cacheDropsIgnoreAppend: defineBooleanSetting("cacheDropsIgnoreAppend", {
    defaultValue: false, server: true, action: "cacheDropsIgnoreAppend", group: "panel",
  }),
  cacheExpanded: defineBooleanSetting("cacheExpanded", {
    defaultValue: true, uiStateReason: "缓存记录区折叠态，仅控制侧栏该区展开/收起，不进设置菜单",
  }),
  showCacheChart: defineBooleanSetting("showCacheChart", {
    defaultValue: true, action: "showCacheChart", group: "panel",
  }),
  cacheChartExpanded: defineBooleanSetting("cacheChartExpanded", {
    defaultValue: true, uiStateReason: "缓存折线图折叠态，仅控制侧栏该区展开/收起，不进设置菜单",
  }),
  showCacheLog: defineBooleanSetting("showCacheLog", {
    defaultValue: false, action: "showCacheLog", group: "panel",
  }),
  cacheLogExpanded: defineBooleanSetting("cacheLogExpanded", {
    defaultValue: false, uiStateReason: "缓存日志折叠态，仅控制侧栏该区展开/收起，不进设置菜单",
  }),
  showCompactionProgress: defineBooleanSetting("showCompactionProgress", {
    defaultValue: true, action: "showCompactionProgress", group: "panel",
  }),
  showBackgroundProgress: defineBooleanSetting("showBackgroundProgress", {
    defaultValue: true, action: "showBackgroundProgress", group: "panel",
  }),
  showSummaries: defineBooleanSetting("showSummaries", {
    defaultValue: true, action: "showSummaries", group: "panel",
  }),
  summariesExpanded: defineBooleanSetting("summariesExpanded", {
    defaultValue: true, uiStateReason: "摘要区折叠态，仅控制侧栏该区展开/收起，不进设置菜单",
  }),
  cacheDropsExpanded: defineBooleanSetting("cacheDropsExpanded", {
    defaultValue: true, uiStateReason: "缓存突变区折叠态，仅控制侧栏该区展开/收起，不进设置菜单",
  }),
  showCacheDrops: defineBooleanSetting("showCacheDrops", {
    defaultValue: true, action: "showCacheDrops", group: "panel",
  }),
  nativeCompactionPromptDismissed: defineBooleanSetting("nativeCompactionPromptDismissed", {
    defaultValue: false, uiStateReason: "已关闭原生压缩提醒的一次性本地状态，关闭后不再弹出提示，不进设置菜单",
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
type ServerSettingsSpec = {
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
    out[key] = def.normalizeOrDefault(Object.hasOwn(value, key) ? value[key] : undefined)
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
    const normalized = def.normalizeOptional(Object.hasOwn(value, key) ? value[key] : undefined)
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
    const raw = Object.hasOwn(value, key) ? value[key] : undefined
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
  const overrideRecord = override as Record<string, unknown>
  for (const [key] of specEntries(spec)) {
    const candidate = Object.hasOwn(overrideRecord, key) ? overrideRecord[key] : undefined
    const baseValue = Object.hasOwn(base, key) ? base[key] : undefined
    if (candidate !== undefined && candidate !== baseValue) out[key] = candidate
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
