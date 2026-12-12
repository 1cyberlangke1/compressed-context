/** RPC 共用 schema：层路径、成功回执、按会话查询入参。 */
/** 配置层路径：全局在前，项目由远到近。 */
export const LayersJson = {
  type: "array",
  items: { type: "string" },
} as const

export const OkJson = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    error: { type: "string" },
  },
  required: ["ok"],
  additionalProperties: false,
} as const

/** 需要明确指定会话的只读查询。 */
export const SessionInputJson = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  required: ["sessionID"],
  additionalProperties: false,
} as const
