/**
 * token 估算的最小结构类型（输入侧）。
 *
 * 输入：`context` 钩子里的 system / tools / messages 原始结构。
 * 输出：仅类型定义，无运行时行为。
 * 预期：避免绑定 @opencode/ai 的具体类，调用方按鸭子类型传入。
 */
/** 单条消息内容的最小结构，避免绑定 @opencode/ai 的具体类。 */
interface FileAttachmentLike {
  readonly mime?: string | undefined
  readonly data?: string | Uint8Array | undefined
  readonly name?: string | undefined
  readonly uri?: string | undefined
  readonly durationSeconds?: number | undefined
}

/** 媒体 source 的最小结构；bytes/base64 可落盘，url/ref 只保留引用。 */
export interface MediaSourceLike {
  readonly type: string
  readonly data?: string | Uint8Array | undefined
  readonly mediaType?: string | undefined
  readonly url?: string | undefined
  readonly provider?: string | undefined
  readonly id?: string | undefined
  readonly expiresAt?: number | undefined
}

export interface ContentPartLike {
  readonly type: string
  readonly text?: string | null | undefined
  readonly name?: string | undefined
  readonly input?: unknown
  readonly result?: unknown
  readonly state?:
    | {
        readonly input?: unknown
        readonly content?: unknown
        readonly output?: unknown
      }
    | undefined
  readonly filename?: string | undefined
  readonly file?: FileAttachmentLike | undefined
  readonly media?:
    | {
        readonly source?: MediaSourceLike | undefined
        readonly mediaType?: string | undefined
        readonly info?:
          | {
              readonly width?: number | undefined
              readonly height?: number | undefined
              readonly durationSeconds?: number | undefined
            }
          | undefined
        readonly providerMetadata?: unknown
      }
    | undefined
}

export interface MessageLike {
  readonly id?: string | undefined
  readonly role?: string
  readonly content: readonly ContentPartLike[]
  /** @opencode/ai 的 Message 用 content；保留 text 兼容旧的扁平静态消息。 */
  readonly text?: string | null | undefined
}

export interface SystemPartLike {
  readonly type: string
  readonly text: string
}

export interface ToolDefinitionLike {
  readonly description?: string
  readonly input?: unknown
}

export interface TokenCategories {
  readonly system: number
  readonly tools: number
  readonly tool: number
  readonly text: number
  readonly recent: number
  readonly summaries: number
  readonly media: number
}
