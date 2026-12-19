/**
 * 设置 RPC 的 JSON Schema（从 `schema-kit.ts` 声明表派生）。
 *
 * 输入：`SETTINGS_SPEC`（全部全局字段）与 `MODEL_OVERRIDE_SPEC`（可覆盖字段）。
 * 输出：`SettingsProperties` 及设置读/写对象的 schema。
 * 预期：schema 里出现的每个键都对应一条声明，声明之外绝不出现——
 *       全局设置没有 `contextLimit`（它只是覆盖字段），不会再漂移进全局属性表。
 */

import { MODEL_OVERRIDE_SPEC, SETTINGS_SPEC, settingsPropertiesJson, type JsonSchema } from "./schema-kit.ts"

/** 配置层路径：全局在前，项目由远到近。 */
const LayersJson = {
  type: "array",
  items: { type: "string" },
} as const

/** 对象型 JSON Schema：`type` 字面量收窄为 `"object"`，索引签名与宿主 JsonSchema 形状对齐。 */
export interface SettingsObjectJson {
  readonly type: "object"
  readonly properties: Readonly<Record<string, JsonSchema>>
  readonly required?: readonly string[]
  readonly additionalProperties?: boolean | JsonSchema
  readonly [key: string]: unknown
}

export const SettingsGetInputJson: SettingsObjectJson = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    layers: LayersJson,
  },
  additionalProperties: false,
}

/**
 * 按模型覆盖的单条结构。
 * 必须显式声明，否则 `{ type: "object" }` 会被 JSON Schema 转成空结构体，
 * 解码时把里面的字段全部剥掉，表现就是「怎么设都会回退」。
 */
export const ModelOverrideJson: SettingsObjectJson = {
  type: "object",
  properties: settingsPropertiesJson(MODEL_OVERRIDE_SPEC),
  additionalProperties: false,
}

/** 键是 `provider/model` 或单独的模型名。 */
export const ModelsJson = {
  type: "object",
  additionalProperties: ModelOverrideJson,
} as const

/** 全局设置属性表：全部声明字段 + 按模型覆盖容器；没有全局 `contextLimit`。 */
export const SettingsProperties: Readonly<Record<string, JsonSchema>> = {
  ...settingsPropertiesJson(SETTINGS_SPEC),
  models: ModelsJson,
}

export const SettingsInputJson: SettingsObjectJson = {
  type: "object",
  properties: {
    ...SettingsProperties,
    layers: LayersJson,
  },
  required: ["triggerPercent"],
  additionalProperties: false,
}

/** 读取结果比写入多一个 resolvedWindow：auto 时从模型原生窗口解析出来的值。 */
export const SettingsOutputJson: SettingsObjectJson = {
  type: "object",
  properties: {
    ...SettingsProperties,
    resolvedWindow: { type: "number" },
  },
  required: ["triggerPercent"],
  additionalProperties: false,
}
