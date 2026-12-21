/** 一条缓存命中样本。 */
const CacheSampleJson = {
  type: "object",
  properties: {
    messageID: { type: "string" },
    at: { type: "number" },
    input: { type: "number" },
    output: { type: "number" },
    cached: { type: "number" },
    hitRate: { type: "number" },
  },
  required: ["messageID", "at", "input", "output", "cached", "hitRate"],
  additionalProperties: false,
} as const

/** 结构树节点 schema：最多 4 层逐层展开，避免递归 $ref 在宿主解码器里不受支持。 */
function dropNodeJson(depth: number): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      key: { type: "string" },
      chars: { type: "number" },
      text: { type: "string" },
      truncated: { type: "boolean" },
      ...(depth > 0 ? { children: { type: "array", items: dropNodeJson(depth - 1) } } : {}),
    },
    required: ["key", "chars"],
    additionalProperties: false,
  }
}

const CacheDropTreeJson = { type: "array", items: dropNodeJson(3) } as const

const CacheDropBreakJson = {
  type: "object",
  properties: {
    segment: { type: "string" },
    offset: { type: "number" },
    before: { type: "string" },
    after: { type: "string" },
  },
  required: ["segment", "offset", "before", "after"],
  additionalProperties: false,
} as const

/** 一条缓存突变记录。 */
const CacheDropJson = {
  type: "object",
  properties: {
    messageID: { type: "string" },
    at: { type: "number" },
    kind: { type: "string", enum: ["primary", "compaction", "title", "generate", "unknown"] },
    model: { type: "string" },
    prevMessageID: { type: "string" },
    prompt: { type: "number" },
    hit: { type: "number" },
    hitRate: { type: "number" },
    prevPrompt: { type: "number" },
    prevHit: { type: "number" },
    prevHitRate: { type: "number" },
    dropPp: { type: "number" },
    tree: CacheDropTreeJson,
    cause: {
      type: "string",
      enum: ["system", "tools", "params", "history", "window", "append", "none", "unknown"],
    },
    breakPoint: CacheDropBreakJson,
    appended: CacheDropBreakJson,
    outline: {
      type: "array",
      items: {
        type: "object",
        properties: { key: { type: "string" }, chars: { type: "number" } },
        required: ["key", "chars"],
        additionalProperties: false,
      },
    },
    request: {
      type: "object",
      properties: {
        segment: { type: "string" },
        text: { type: "string" },
        truncated: { type: "boolean" },
      },
      required: ["segment", "text", "truncated"],
      additionalProperties: false,
    },
    bodies: {
      type: "object",
      properties: {
        body: { type: "string" },
        previousBody: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  required: [
    "messageID",
    "at",
    "prevMessageID",
    "prompt",
    "hit",
    "hitRate",
    "prevPrompt",
    "prevHit",
    "prevHitRate",
    "dropPp",
    "cause",
  ],
  additionalProperties: false,
} as const

export const CacheHistoryOutputJson = {
  type: "object",
  properties: {
    samples: { type: "array", items: CacheSampleJson },
    drops: { type: "array", items: CacheDropJson },
    migrating: { type: "boolean" },
  },
  required: ["samples", "drops"],
  additionalProperties: false,
} as const

/** 单条突变记录的完整报文；只由弹窗按需请求，不随侧栏列表下发。 */
export const CacheDropBodiesInputJson = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    messageID: { type: "string" },
  },
  required: ["sessionID", "messageID"],
  additionalProperties: false,
} as const

export const CacheDropBodiesOutputJson = {
  type: "object",
  properties: {
    body: { type: "string" },
    previousBody: { type: "string" },
  },
  additionalProperties: false,
} as const
