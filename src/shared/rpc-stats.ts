export const ContextStatsJson = {
  type: "object",
  properties: {
    system: { type: "number" },
    tools: { type: "number" },
    tool: { type: "number" },
    text: { type: "number" },
    recent: { type: "number" },
    summaries: { type: "number" },
    media: { type: "number" },
    estimatedTotal: { type: "number" },
    at: { type: "number" },
    lastEstimate: { type: "number" },
    lastReal: { type: "number" },
  },
  required: ["system", "tools", "tool", "text", "recent", "summaries", "media", "estimatedTotal", "at"],
  additionalProperties: false,
} as const

export const StatsOutputJson = {
  type: "object",
  properties: {
    stats: ContextStatsJson,
  },
  additionalProperties: false,
} as const
