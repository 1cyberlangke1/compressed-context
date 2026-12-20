import type { Plugin } from "@opencode/plugin"

import { isCompactionLockOwner } from "./inflight.ts"
import { MAX_DISTILL_ROUNDS, type Block, type CompactionPhase, type State } from "./state.ts"
import { MAX_RETRY_ATTEMPTS } from "./state/transitions.ts"
import { stateStore } from "./state-store.ts"

/** 摘要链的一次推进：已落盘块、未提交块、已合并轮数。 */
export interface CompactionChain {
  readonly blocks: readonly Block[]
  readonly pending: Block | undefined
  readonly rounds: number
}

/**
 * 输入：当前摘要估算 token + 预算 token + 是否需要折 T1。
 * 输出：预估总阶段数（至少 1，上限 MAX_DISTILL_ROUNDS + 1）。
 * 预期：用于安慰进度条的分段锚点；实际阶段数动态修正，不会卡死。
 */
export function estimateTotalStages(
  currentSummaryTokens: number,
  budgetTokens: number,
  willFold: boolean,
): number {
  const base = willFold ? 1 : 0
  if (budgetTokens <= 0 || currentSummaryTokens <= budgetTokens) return Math.max(1, base)
  const ratio = currentSummaryTokens / budgetTokens
  const extraMerges = Math.min(MAX_DISTILL_ROUNDS, Math.max(1, Math.ceil(Math.log2(ratio) + 0.5)))
  return Math.max(1, base + extraMerges)
}

/** 保留既有 nudge 计数与基线字段（用于失败/部分失败写回时不抹掉进度）。 */
function preserveNudgeFields(current: State): Partial<Pick<State, "nudgeBaselineTokens" | "nudgeAnchorTokens" | "nudgeCount">> {
  return {
    ...(current.nudgeBaselineTokens === undefined ? {} : { nudgeBaselineTokens: current.nudgeBaselineTokens }),
    ...(current.nudgeAnchorTokens === undefined ? {} : { nudgeAnchorTokens: current.nudgeAnchorTokens }),
    ...(current.nudgeCount === undefined ? {} : { nudgeCount: current.nudgeCount }),
  }
}

/**
 * 剔除角色标签行与空工具外壳（{} / []）后是否仍有实质正文。
 * 预期：避免空转调用模型后再因 summary > source 失败。
 */
export function hasSubstantiveTranscriptBody(transcript: string): boolean {
  const strippedBody = transcript
    .replace(/^\[[^\]]+\]\s*/gm, "")
    .replace(/^(?:USER|ASSISTANT|SYSTEM|TOOL):/gim, "")
    .replace(/^\s*(?:\{\}|\[\])\s*$/gm, "")
    .trim()
  return strippedBody.length > 0
}

/** 持久化当前摘要链（支持阶段中途断点落盘与收尾写入 phase / error / attempts）。 */
export async function saveCompactionState(input: {
  readonly storage: Plugin.Context["storage"]
  readonly sessionID: string
  readonly lockToken: symbol
  readonly chain: CompactionChain
  readonly phase: CompactionPhase | undefined
  readonly error: string | undefined
  readonly attemptsMode?: number | "increment"
}): Promise<number> {
  if (!isCompactionLockOwner(input.sessionID, input.lockToken)) {
    throw new Error("compaction lock lost")
  }
  return stateStore(input.storage).transact(input.sessionID, (current) => {
    const pending = input.chain.pending
    const attempts =
      input.attemptsMode === "increment"
        ? current.attempts + 1
        : (input.attemptsMode ?? (input.error === undefined ? 0 : current.attempts))
    const resolvedPhase = attempts >= MAX_RETRY_ATTEMPTS && input.error !== undefined ? undefined : input.phase
    const next: State = {
      blocks: input.chain.blocks,
      attempts,
      ...(pending === undefined ? {} : { pending, pendingAt: Date.now() }),
      ...(resolvedPhase === undefined ? {} : { phase: resolvedPhase }),
      distillRounds: input.chain.rounds,
      ...(input.error === undefined
        ? { nudgeCount: 0 }
        : { lastError: input.error, lastErrorAt: Date.now(), ...preserveNudgeFields(current) }),
    }
    return { next, result: attempts }
  })
}

/** 未捕获异常路径记录失败原因与递增重试次数；写入失败不得掩盖原始错误。 */
export async function recordCompactionFailure(
  storage: Plugin.Context["storage"],
  sessionID: string,
  lockToken: symbol,
  error: unknown,
): Promise<void> {
  if (!isCompactionLockOwner(sessionID, lockToken)) return
  try {
    await stateStore(storage).transact(sessionID, (current) => {
      const nextAttempts = current.attempts + 1
      const nextPhase = nextAttempts >= MAX_RETRY_ATTEMPTS ? undefined : current.phase
      const next: State = {
        blocks: current.blocks,
        attempts: nextAttempts,
        ...(current.pending === undefined ? {} : { pending: current.pending }),
        ...(current.pendingAt === undefined ? {} : { pendingAt: current.pendingAt }),
        ...(nextPhase === undefined ? {} : { phase: nextPhase }),
        ...(current.distillRounds === undefined ? {} : { distillRounds: current.distillRounds }),
        ...preserveNudgeFields(current),
        lastError: error instanceof Error ? (error.stack ?? error.message) : String(error),
        lastErrorAt: Date.now(),
      }
      return { next, result: undefined }
    })
  } catch {
    // 存储写入失败不得掩盖原始压缩错误
  }
}
