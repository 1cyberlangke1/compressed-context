import type { Plugin } from "@opencode/plugin"

import { createKernel, defineFeature } from "../../core/kernel.ts"

export type CompactionEventType = "ended" | "failed"

/**
 * 会话事件分发声明的事件类型元组（顺序与 `dispatch.ts` 的 switch 分支一致）。
 * 输入：无（模块常量）。
 * 输出：本插件订阅并处理的全部宿主事件类型。
 * 预期：新宿主按此过滤投递；旧宿主忽略 types 时由 switch 守卫兜底，未知类型仍被忽略。
 *       新增分发分支必须加进这里，否则新宿主下该事件永远收不到——契约测试会核对。
 */
const SESSION_EVENT_TYPES = [
  "session.step.ended",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.revert.committed",
  "session.usage.updated",
  "session.idle",
  "session.execution.succeeded",
  "session.moved",
  "session.model.selected",
  "session.deleted",
] as const

/**
 * 会话事件功能特征：事件集合只声明一次，内核派生 `HANDLED_EVENT_TYPES`。
 * 输入：无（模块常量）。
 * 输出：会话事件特征。
 * 预期：`handledEventTypes` 与 `SESSION_EVENT_TYPES` 逐项一致（保序、去重由内核保证）。
 */
export const sessionEventsFeature = defineFeature({
  name: "session-events",
  events: SESSION_EVENT_TYPES,
})

const sessionEventsKernel = createKernel([sessionEventsFeature])

/** 已处理事件类型：从特征派生，类型仍收窄为声明元组。 */
export const HANDLED_EVENT_TYPES: typeof SESSION_EVENT_TYPES =
  sessionEventsKernel.handledEventTypes as typeof SESSION_EVENT_TYPES

/** 输入：无（类型派生）。输出：`HANDLED_EVENT_TYPES` 的元素联合类型。 */
export type HandledEventType = (typeof HANDLED_EVENT_TYPES)[number]

const HANDLED_EVENT_TYPE_SET: ReadonlySet<string> = new Set(HANDLED_EVENT_TYPES)

/**
 * 输入：任意事件类型字符串。
 * 输出：是否在 `HANDLED_EVENT_TYPES` 内（类型谓词，收窄为 `HandledEventType`）。
 * 预期：未知/未来事件类型返回 false，由分发守卫忽略。
 */
export function isHandledEventType(value: string): value is HandledEventType {
  return HANDLED_EVENT_TYPE_SET.has(value)
}

/**
 * 输入：无（类型派生）。
 * 输出：订阅时传给宿主的选项形状 = 宿主声明的 SubscribeOptions ∩ 本插件的 types。
 * 预期：@opencode/plugin 2.1.2 的 SubscribeOptions 尚无 types 字段，
 *       这里以交叉类型给出本地形状，运行时原样透传；变量形式传入不触发多余属性检查，
 *       旧宿主忽略 types 后行为与改前完全一致。
 */
export type EventSubscribeOptions = NonNullable<Parameters<Plugin.Context["event"]["subscribe"]>[0]> & {
  readonly types: typeof HANDLED_EVENT_TYPES
}

export interface SessionEventOptions {
  readonly onSessionIdle?: (sessionID: string) => void
  readonly onSessionDeleted?: (sessionID: string) => void
  readonly onCompactionEnded?: (sessionID: string) => void
  readonly onStepEnded?: (input: {
    readonly sessionID: string
    readonly messageID: string
    readonly tokens: {
      readonly input: number
      readonly output: number
      readonly reasoning: number
      readonly cache: { readonly read: number; readonly write: number }
    }
  }) => void | Promise<void>
}
