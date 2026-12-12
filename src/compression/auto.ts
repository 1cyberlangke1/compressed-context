/**
 * 输入：调用方 import 本模块。
 * 输出：自动压缩相关的全部公开导出（与拆分前一致）。
 * 预期：具体实现在 `./auto/` 子模块，本文件仅作兼容编排层。
 */
export { buildNudgeText, maybeNudge, type NudgeInput } from "./nudge.ts"
export { resolveLimit } from "./window-limit.ts"
export {
  cachedPromptTokens,
  forgetPromptTokens,
  measuredPromptTokens,
  rememberPromptTokens,
} from "./auto/prompt-tokens.ts"
export { maybeAutoCompress, maybeAutoCompressStep, type AutoInput } from "./auto/trigger.ts"
export { COMPACTION_WAIT_MS, waitForCompaction } from "./auto/wait.ts"
