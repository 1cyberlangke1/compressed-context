import { LayersJson } from "./rpc-common.ts"

export const SettingsGetInputJson = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    layers: LayersJson,
  },
  additionalProperties: false,
} as const

/**
 * 按模型覆盖的单条结构。
 * 必须显式声明，否则 `{ type: "object" }` 会被 JSON Schema 转成空结构体，
 * 解码时把里面的字段全部剥掉，表现就是「怎么设都会回退」。
 */
export const ModelOverrideJson = {
  type: "object",
  properties: {
    contextLimit: { anyOf: [{ type: "string", enum: ["auto"] }, { type: "number" }] },
    triggerPercent: { type: "number" },
    nudgeGrowthTokens: { type: "number" },
    summaryBlockPercent: { type: "number" },
    summaryTotalPercent: { type: "number" },
    recentT1Blocks: { type: "number" },
  },
  additionalProperties: false,
} as const

/** 键是 `provider/model` 或单独的模型名。 */
export const ModelsJson = {
  type: "object",
  additionalProperties: ModelOverrideJson,
} as const

export const SettingsProperties = {
  models: ModelsJson,
  contextLimit: {
    anyOf: [{ type: "string", enum: ["auto"] }, { type: "number" }],
  },
  triggerPercent: { type: "number" },
  nudgeGrowthTokens: { type: "number" },
  summaryBlockPercent: { type: "number" },
  summaryTotalPercent: { type: "number" },
  recentT1Blocks: { type: "number" },
  summaryLanguage: { type: "string", enum: ["auto", "zh", "en"] },
  summaryFormat: { type: "string", enum: ["json", "markdown", "babel"] },
  autoCompress: { type: "boolean" },
  enableCompressTool: { type: "boolean" },
  enableDecompressTool: { type: "boolean" },
  enableCheckpointTreeTool: { type: "boolean" },
  showTimeline: { type: "boolean" },
  showBlockTokens: { type: "boolean" },
  decompressInlineMax: { type: "number" },
  decompressTempCap: { type: "number" },
  decompressTempMaxAgeHours: { type: "number" },
  decompressShowTokens: { type: "boolean" },
  cacheDropsEnabled: { type: "boolean" },
  cacheDropsThreshold: { type: "number" },
  cacheDropsMaxRecords: { type: "number" },
  cacheDropsIgnoreAppend: { type: "boolean" },
  cacheDropsExpanded: { type: "boolean" },
  showCacheDrops: { type: "boolean" },
  enabled: { type: "boolean" },
  expanded: { type: "boolean" },
  locale: { type: "string", enum: ["auto", "zh", "en"] },
  cacheExpanded: { type: "boolean" },
  showCacheChart: { type: "boolean" },
  cacheChartExpanded: { type: "boolean" },
  showCacheLog: { type: "boolean" },
  cacheLogExpanded: { type: "boolean" },
  showSummaries: { type: "boolean" },
  summariesExpanded: { type: "boolean" },
  nativeCompactionPromptDismissed: { type: "boolean" },
} as const

export const SettingsInputJson = {
  type: "object",
  properties: {
    ...SettingsProperties,
    layers: LayersJson,
  },
  required: ["triggerPercent"],
  additionalProperties: false,
} as const

/** 读取结果比写入多一个 resolvedWindow：auto 时从模型原生窗口解析出来的值。 */
export const SettingsOutputJson = {
  type: "object",
  properties: {
    ...SettingsProperties,
    resolvedWindow: { type: "number" },
  },
  required: ["triggerPercent"],
  additionalProperties: false,
} as const
