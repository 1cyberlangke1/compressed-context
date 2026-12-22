import type { Schema } from "effect"

import { expandSourceIds, idNumber } from "../../shared/blocks.ts"
import type { Summary } from "../schema.ts"

/** 压缩层级：1 = 原文摘要，2+ = 摘要再蒸馏；同层合并产出层+1，最高 MAX_TIER。 */
export type Tier = number

/** 层级上限：顶层再做合并时仍是这个层，形成「滚动累积块」。 */
export const MAX_TIER = 3

/** 下一次 compaction 的目标层级；旧数据 "t2"/"t3" 读取时映射成 2/3。 */
export type CompactionPhase = number

/** 一个已落盘或待落盘的压缩块。 */
export interface Block {
  readonly id: string
  readonly tier: Tier
  /**
   * 树高：T1 块 = 1；合并块 = 1 + 子块最大高度。
   * 与 tier 解耦（tier 封顶 3 后仍会继续增长），供 UI 渐变与统计使用；读取是字段访问，O(1)。
   */
  readonly height: number
  readonly summary: Summary
  readonly fromId: string
  readonly toId: string
  /** 这个块代表的原始 token 总量；合并块等于所有子块之和。 */
  readonly sourceTokens: number
  /** 这个块摘要的估算 token 量。 */
  readonly summaryTokens: number
  readonly at: number
  /** active 链中的顺序；合并块占第一个源块的位置。 */
  readonly order: number
  /** 被本块合并的源块；空表示原始 T1 块。旧数据用这个字段。 */
  readonly sourceBlockIds?: readonly string[]
  /**
   * 子块 id 连续时的紧凑存法：`b3..b6` 只存两个端点。
   * 与 `sourceBlockIds` 互斥；读取时用 `sourceIdsOf()` 统一展开。
   */
  readonly sourceRange?: { readonly first: string; readonly last: string }
}

/**
 * 输入：块；输出：它的子块 id 列表。
 * 预期：`sourceRange` 与 `sourceBlockIds` 二选一；两种情况都展开成同一个列表，
 *       调用方不用关心存的是哪一种。
 */
export function sourceIdsOf(block: {
  readonly sourceBlockIds?: readonly string[] | undefined
  readonly sourceRange?: { readonly first: string; readonly last: string } | undefined
}): readonly string[] {
  return expandSourceIds(block)
}

/**
 * 输入：子块 id 列表；输出：能压成闭区间时返回端点，否则 undefined。
 * 预期：只有 id 数字连续（b3,b4,b5）才压缩；b3,b6 这种带空洞的必须存完整列表。
 */
export function contiguousRange(ids: readonly string[]): { first: string; last: string } | undefined {
  if (ids.length < 2) return undefined
  const numbers = ids.map((id) => idNumber(id))
  if (numbers.some((value) => value === undefined)) return undefined
  const sorted = [...(numbers as number[])].sort((left, right) => left - right)
  const contiguous = sorted.every((value, index) => index === 0 || value === (sorted[index - 1] ?? 0) + 1)
  if (!contiguous) return undefined
  return { first: `b${(sorted[0] ?? 0).toString()}`, last: `b${(sorted[sorted.length - 1] ?? 0).toString()}` }
}

/** 待合入下一次压缩的尾部纠错记录：不改写旧 checkpoint 前缀，下一次压缩时真正覆写进块链。 */
export interface BlockCorrection {
  readonly blockID: string
  /** 纠错所基于的源块 `Block.at`，用于防止旧纠错误覆盖后续被替换的块。 */
  readonly baseAt: number
  readonly summary: Summary
  readonly summaryTokens: number
  /** 保存该纠错的时间戳（毫秒）。 */
  readonly at: number
}

/** 每个会话一份的压缩状态。 */
export interface State {
  readonly blocks: readonly Block[]
  readonly pending?: Block
  /** 尚未合入 checkpoint 的尾部摘要块纠错列表；仅在确认新 checkpoint 落盘后清除。 */
  readonly pendingCorrections?: readonly BlockCorrection[]
  /** pending 挂起的时间戳（毫秒）；转正/丢弃后清除。事件丢失时按它兜底过期。 */
  readonly pendingAt?: number
  /** 下一次 compaction 是二级压缩；T1 时缺省。 */
  readonly phase?: CompactionPhase
  readonly attempts: number
  readonly lastError?: string
  /** 最近一次压缩失败的时间戳（ms）；用于持续断网时的指数退避熔断。 */
  readonly lastErrorAt?: number
  /** 上一次主动压缩提醒时的上下文 token 数（步进游标）；缺省表示还没建立基线。 */
  readonly nudgeBaselineTokens?: number
  /** 自上次压缩（或会话起始）以来的绝对原点 token 数；不随单次提醒覆盖，用于计算累计增长（50k -> 100k -> 150k）。 */
  readonly nudgeAnchorTokens?: number
  /** 已发出的主动压缩提醒次数。 */
  readonly nudgeCount?: number
  /**
   * 自上次 T1 以来连续合并了几刀。
   * 预期：摘要怎么合都压不进预算时用它刹住连环压缩；新 T1 落盘时归零。
   */
  readonly distillRounds?: number
}

/** pending 超过这个时长还没被事件转正就视为丢失，强制转正（宁可重复展示摘要，不可卡死会话）。 */
export const PENDING_TIMEOUT_MS = 10 * 60_000

/** 服务端 storage 的最小接口，便于测试替身。 */
export interface StorageLike {
  get(key: string): Promise<Schema.Json | undefined>
  set(key: string, value: Schema.Json): Promise<void>
  remove(key: string): Promise<void>
}

export const STATE_PREFIX = "compression:state:"

/** 同一次 T1 之后最多连合几刀：防止「怎么合都压不进预算」时无限连环压缩。 */
export const MAX_DISTILL_ROUNDS = 8

export const EMPTY_STATE: State = { blocks: [], attempts: 0 }

/** 输入：sessionID；输出：storage key。 */
export function stateKey(sessionID: string): string {
  return STATE_PREFIX + sessionID
}

/** 输入：块列表；输出：下一个可用的 order。 */
export function nextOrder(blocks: readonly Block[]): number {
  return (
    blocks.reduce((max, block) => (Number.isFinite(block.order) && block.order > max ? block.order : max), 0) +
    1
  )
}

/** 输入：已落盘块 + 可选 pending；输出：下一个可用的 bN id。 */
export function nextBlockId(blocks: readonly Block[], pending?: Block): string {
  let max = 0
  const all = pending === undefined ? blocks : [...blocks, pending]
  for (const block of all) {
    const match = /^b(\d+)$/.exec(block.id)
    if (match === null) continue
    const numeric = Number(match[1])
    if (Number.isSafeInteger(numeric) && numeric > max) max = numeric
  }
  return `b${(max + 1).toString()}`
}
