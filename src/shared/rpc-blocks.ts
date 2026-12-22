/** 摘要块：服务端返回 active 链，body 是渲染好的 markdown。 */
const BlockJson = {
  type: "object",
  properties: {
    id: { type: "string" },
    tier: { type: "number", minimum: 1 },
    height: { type: "number", minimum: 1 },
    format: { type: "string", enum: ["json", "markdown", "babel"] },
    title: { type: "string" },
    at: { type: "number" },
    sourceTokens: { type: "number" },
    summaryTokens: { type: "number" },
    sourceBlockIds: { type: "array", items: { type: "string" } },
    sourceRange: {
      type: "object",
      properties: { first: { type: "string" }, last: { type: "string" } },
      required: ["first", "last"],
      additionalProperties: false,
    },
    body: { type: "string" },
    pendingCorrection: { type: "boolean" },
  },
  required: ["id", "tier", "height", "format", "title", "at", "sourceTokens", "summaryTokens", "body"],
  additionalProperties: false,
} as const

export const BlocksOutputJson = {
  type: "object",
  properties: { blocks: { type: "array", items: BlockJson } },
  required: ["blocks"],
  additionalProperties: false,
} as const

/** 摘要块编辑模式：tail 仅在尾部追加纠错（保缓存，下次压缩时真正合入）；inplace 原地覆写块内容。 */
export type EditBlockMode = "inplace" | "tail"

/**
 * 编辑一个摘要块。
 * expectedAt 是乐观并发令牌：TUI 打开编辑器时看到的 `block.at`，服务端比对不上就拒绝，
 * 避免把已经被合并掉的旧块写回去。
 */
export const BlockUpdateInputJson = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    blockID: { type: "string" },
    expectedAt: { type: "number" },
    text: { type: "string" },
    mode: { type: "string", enum: ["inplace", "tail"] },
  },
  required: ["sessionID", "blockID", "expectedAt", "text"],
  additionalProperties: false,
} as const

/** 编辑失败原因码；界面文案在语言文件里按码取。 */
export type EditBlockErrorCode =
  | "compacting"
  | "nul"
  | "notFound"
  | "merged"
  | "stale"
  | "legacyJson"
  | "badHeader"
  | "tooLong"
  | "notSmaller"
  | "chainBudget"
  | "noSession"
  | "foreignSession"

/** 编辑回执：失败时 code 必填，a / b 是文案里要插的数字。 */
export interface BlockUpdateResult {
  readonly ok: boolean
  readonly code?: EditBlockErrorCode
  readonly a?: string
  readonly b?: string
}

/** 编辑回执：ok 为假时用 code + 数字参数回传原因，文案由 TUI 按语言渲染。 */
export const BlockUpdateOutputJson = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    code: { type: "string" },
    a: { type: "string" },
    b: { type: "string" },
  },
  required: ["ok"],
  additionalProperties: false,
} as const
