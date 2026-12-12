/**
 * 输入：调用方 import 本模块。
 * 输出：摘要相关的全部公开导出（与拆分前一致）。
 * 预期：具体实现在 `./summarize/` 子模块，本文件仅作兼容编排层。
 */
export { sessionGenerator, summarizeChoiceInstruction, summarizeInstruction } from "./summarize/execution.ts"
export { buildMergeInstruction, buildT1Instruction } from "./summarize/prompts.ts"
export {
  type GenerateLike,
  type MergeBlockSummary,
  type ModelRefLike,
  type SessionGenerateLike,
  type SummaryChoiceCandidate,
  type SummaryPromptOptions,
} from "./summarize/types.ts"
