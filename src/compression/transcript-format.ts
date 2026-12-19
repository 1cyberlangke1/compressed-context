/**
 * 纯函数消息序列化格式：将可压缩消息转为落盘 `StoredMessage`。
 * 预期：零存储/数据库依赖，供 `transcript-store.ts` 与 `transcript-db.ts` 共同引用，保持导入图无环。
 */

import type { MediaSourceLike, MessageLike } from "./select.ts"

/** 落盘的媒体 source：bytes 统一转 base64；url/ref 只存引用。 */
export interface StoredMediaSource {
  readonly type: "base64" | "url" | "ref" | "unknown"
  readonly data?: string
  readonly mediaType?: string
  readonly url?: string
  readonly provider?: string
  readonly id?: string
  readonly expiresAt?: number
}

/** 落盘的单条 part；reasoning 不进入这里。 */
export interface StoredPart {
  readonly type: "text" | "tool-call" | "tool-result" | "media"
  readonly text?: string
  readonly name?: string
  readonly input?: unknown
  readonly result?: unknown
  readonly filename?: string
  readonly media?: {
    readonly source: StoredMediaSource
    readonly info?: unknown
  }
}

/** 落盘的单条消息。 */
export interface StoredMessage {
  readonly id?: string
  readonly role: string
  readonly content: readonly StoredPart[]
}

function isBytes(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array
}

function storeSource(source: MediaSourceLike | undefined): StoredMediaSource {
  if (source === undefined) return { type: "unknown" }
  if (source.type === "bytes") {
    const data = isBytes(source.data)
      ? Buffer.from(source.data).toString("base64")
      : typeof source.data === "string"
        ? source.data
        : ""
    return {
      type: "base64",
      ...(data.length === 0 ? {} : { data }),
      ...(source.mediaType === undefined ? {} : { mediaType: source.mediaType }),
    }
  }
  if (source.type === "base64") {
    return {
      type: "base64",
      ...(typeof source.data === "string" ? { data: source.data } : {}),
      ...(source.mediaType === undefined ? {} : { mediaType: source.mediaType }),
    }
  }
  if (source.type === "url") {
    return {
      type: "url",
      ...(source.url === undefined ? {} : { url: source.url }),
      ...(source.mediaType === undefined ? {} : { mediaType: source.mediaType }),
      ...(source.expiresAt === undefined ? {} : { expiresAt: source.expiresAt }),
    }
  }
  if (source.type === "ref") {
    return {
      type: "ref",
      ...(source.provider === undefined ? {} : { provider: source.provider }),
      ...(source.id === undefined ? {} : { id: source.id }),
      ...(source.mediaType === undefined ? {} : { mediaType: source.mediaType }),
    }
  }
  return { type: "unknown", ...(source.mediaType === undefined ? {} : { mediaType: source.mediaType }) }
}

/** 输入：可压缩消息；输出：落盘消息；预期：跳过 reasoning 和其他未知 part。 */
export function toStoredMessage(message: MessageLike): StoredMessage {
  const content: StoredPart[] = []
  for (const part of message.content) {
    if (part.type === "text" && typeof part.text === "string") {
      content.push({ type: "text", text: part.text })
      continue
    }
    if (part.type === "tool-call") {
      content.push({
        type: "tool-call",
        ...(part.name === undefined ? {} : { name: part.name }),
        input: part.input,
      })
      continue
    }
    if (part.type === "tool-result") {
      content.push({
        type: "tool-result",
        ...(part.name === undefined ? {} : { name: part.name }),
        result: part.result,
      })
      continue
    }
    if (part.type === "media") {
      content.push({
        type: "media",
        ...(part.filename === undefined ? {} : { filename: part.filename }),
        media: {
          source: storeSource(part.media?.source),
          ...(part.media?.info === undefined ? {} : { info: part.media.info }),
        },
      })
    }
  }
  return {
    ...(message.id === undefined ? {} : { id: message.id }),
    role: message.role,
    content,
  }
}
