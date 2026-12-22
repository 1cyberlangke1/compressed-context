import { CHECKPOINT_PREFIX, CORRECTION_HEADER } from "../shared/parts.ts"
import type {
  ContentPartLike,
  MediaSourceLike,
  MessageLike as SharedMessageLike,
} from "../shared/tokens-types.ts"

export type { ContentPartLike, MediaSourceLike }

/** 单条消息的最小结构（select.ts 侧要求 role 必填）。 */
export interface MessageLike extends SharedMessageLike {
  readonly role: string
}

/** 输入：消息；输出：纯文本（只拼 text part）。 */
export function messageText(message: MessageLike): string {
  const direct = typeof message.text === "string" ? message.text : ""
  const content: readonly ContentPartLike[] = Array.isArray(message.content)
    ? message.content
    : []
  const parts = content
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n")
  return [direct, parts].filter((text) => text.length > 0).join("\n")
}

/** 输入：消息；输出：是否是 checkpoint 消息。 */
export function isCheckpoint(message: MessageLike): boolean {
  return messageText(message).trimStart().startsWith(CHECKPOINT_PREFIX)
}

/** 输入：消息；输出：是否是尾部摘要纠错消息（不可重复折入新 T1 原文，也不充当真实 lastUser）。 */
export function isCorrectionMessage(message: MessageLike): boolean {
  return message.role === "user" && messageText(message).trimStart().startsWith(CORRECTION_HEADER)
}

/**
 * 输入：当前请求的消息列表。
 * 输出：可压缩的消息（最后一条真实 user 之前，排除 checkpoint 与尾部纠错消息）。
 * 预期：没有真实 user 消息时返回空数组。
 */
export function eligibleMessages(messages: readonly MessageLike[]): readonly MessageLike[] {
  const lastUser = messages.findLastIndex(
    (message) => message.role === "user" && !isCorrectionMessage(message),
  )
  if (lastUser <= 0) return []
  return messages
    .slice(0, lastUser)
    .filter((message) => !isCheckpoint(message) && !isCorrectionMessage(message))
}

/** 可压缩判定报告：compress 工具失败文案用它说清「为什么没有东西可压」。 */
export interface EligibilityReport {
  /** 消息总数。 */
  readonly total: number
  /** 可压缩数。 */
  readonly eligible: number
  /** checkpoint（已折叠）消息数。 */
  readonly checkpoints: number
  /** 最后一条 user（含）之后的消息数：它们是当前回合，不可压。 */
  readonly afterLastUser: number
  /** 是否存在已完成的回合（最后一条 user 不是第一条）：false = 累积不够。 */
  readonly hasCompletedTurn: boolean
}

/**
 * 输入：当前请求的消息列表。
 * 输出：可压缩判定报告（总数、可压缩数、checkpoint 数、最后一条 user 之后的消息数）。
 * 预期：eligible=0 且 hasCompletedTurn=false → 消息太少没累积够；
 *       eligible=0 且 true → slice 内全是 checkpoint，历史已全部折叠。
 */
export function eligibilityReport(messages: readonly MessageLike[]): EligibilityReport {
  const lastUser = messages.findLastIndex(
    (message) => message.role === "user" && !isCorrectionMessage(message),
  )
  return {
    total: messages.length,
    eligible: eligibleMessages(messages).length,
    checkpoints: messages.filter((message) => isCheckpoint(message)).length,
    afterLastUser: lastUser <= 0 ? messages.length : messages.length - lastUser,
    hasCompletedTurn: lastUser > 0,
  }
}

/**
 * 输入：compaction 钩子的 older 消息。
 * 输出：可压缩消息（排除 checkpoint）。
 * 预期：older 里没有“当前 user”可排除，不能复用 eligibleMessages。
 */
export function olderMessages(messages: readonly MessageLike[]): readonly MessageLike[] {
  return messages.filter((message) => !isCheckpoint(message) && !isCorrectionMessage(message))
}

/** 输入：消息列表；输出：首尾带 id 的消息 id；没有可用 id 时返回 undefined。 */
export function messageRange(
  messages: readonly MessageLike[],
): { readonly fromId: string; readonly toId: string } | undefined {
  const first = messages.find((message) => message.id !== undefined)
  const last = [...messages].reverse().find((message) => message.id !== undefined)
  if (first?.id === undefined || last?.id === undefined) return undefined
  return { fromId: first.id, toId: last.id }
}

