import type { SummaryFormat, SummaryLanguage } from "../../shared/settings.ts"
import type { Tier } from "../state.ts"

/** 摘要提示词的可调部分；只改尾部指令，不改会话前缀。 */
export interface SummaryPromptOptions {
  readonly maxChars?: number
  readonly totalChars?: number
  readonly language?: SummaryLanguage
  readonly format?: SummaryFormat
}

/** 模型引用的最小结构。 */
export interface ModelRefLike {
  readonly providerID: string
  readonly id: string
  readonly variant?: string | undefined
}

/** ctx.generate 的最小结构，便于测试替身。 */
export interface GenerateLike {
  text(input: { prompt: string; model?: ModelRefLike }): Promise<{ text: string }>
}

/** ctx.session.generate 的最小结构：历史由 session 前缀提供，只追加 prompt。 */
export interface SessionGenerateLike {
  generate(input: { sessionID: string; prompt: string }): Promise<{ text: string }>
}

/** 提示词里描述一个待合并块所需的最小信息。 */
export interface MergeBlockSummary {
  readonly id: string
  readonly tier: Tier
  readonly title: string
  readonly goal: string
}

/** 多候选合并时，模型要额外返回的候选信息。 */
export interface SummaryChoiceCandidate {
  /** 1 开始的选择编号。 */
  readonly index: number
  /** 候选描述，例如 `b1 T2 "title" — goal + b2 ... → T3`。 */
  readonly description: string
  /** 这对块的完整 transcript 字符数，用于校验摘要确实更小。 */
  readonly sourceChars: number
  readonly tier: Tier
}
