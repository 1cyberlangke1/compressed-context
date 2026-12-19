import type { Plugin } from "@opencode/plugin"

import { resolveForModel, resolveSummaryLimits } from "../shared/settings.ts"
import { priceText } from "../shared/tokens.ts"
import { renderActiveSummary } from "./active-summary-cache.ts"
import { resolveLimit } from "./auto.ts"
import { createT1Block } from "./block.ts"
import { distillOnce, pickMergeGroup, planT1Phase } from "./distill.ts"
import {
  acquireCompactionLock,
  endCompaction,
  isCompactionLockOwner,
  refreshCompactionLock,
} from "./inflight.ts"
import { publishCompactionProgress } from "./progress.ts"
import { activeBlocks } from "./render.ts"
import { messageRange, olderMessages, type MessageLike } from "./select.ts"
import { loadServerSettings } from "./settings.ts"
import {
  loadState,
  MAX_DISTILL_ROUNDS,
  MAX_TIER,
  type Block,
  type CompactionPhase,
  type State,
} from "./state.ts"
import { MAX_RETRY_ATTEMPTS } from "./state/transitions.ts"
import { stateStore } from "./state-store.ts"
import { buildT1Instruction, sessionGenerator, summarizeInstruction } from "./summarize.ts"
import type { ModelRefLike } from "./summarize.ts"
import { buildTranscript } from "./transcript.ts"
import { saveTranscriptToIndex } from "./transcript-store.ts"
import { MIN_SOURCE_CHARS, MIN_SUMMARY_CHARS, validateSummary } from "./validate.ts"

/** compaction 钩子需要的最小事件形状。 */
export interface CompactionEvent {
  readonly sessionID: string
  readonly messages: readonly MessageLike[]
  readonly model: ModelRefLike
  readonly signal?: AbortSignal
  readonly generateTimeoutMs?: number
  result?: { summary: string; metadata?: Record<string, unknown> }
}

/** 摘要链的一次推进：已落盘块、未提交块、已合并轮数。 */
interface Chain {
  readonly blocks: readonly Block[]
  readonly pending: Block | undefined
  readonly rounds: number
}

/**
 * 输入：当前摘要估算 token + 预算 token + 是否需要折 T1。
 * 输出：预估总阶段数（至少 1，上限 MAX_DISTILL_ROUNDS + 1）。
 * 预期：用于安慰进度条的分段锚点；实际阶段数动态修正，不会卡死。
 */
function estimateTotalStages(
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

/**
 * 输入：插件上下文 + compaction 事件。
 * 输出：无。
 * 预期：
 *   1. 单次大压缩：在同一次 compaction 钩子里顺序执行「折入新原文(T1) → 循环多级合并(T1→T2→T3...)」，
 *      直到摘要回到预算内、达到 MAX_DISTILL_ROUNDS、或检测到无进展（压不下去）为止；
 *   2. 阶段断点回收：每成功完成一个子阶段立刻落盘；若第 3/4 级失败，绝不丢弃前两级已成功结果，
 *      直接以已缩小的有效摘要完成本次宿主压缩并记录 lastError，后续无需重复请求前两级；
 *   3. 绝不无限重试：连续失败达到 MAX_RETRY_ATTEMPTS 自动清掉 phase 刹车；
 *   4. 严格会话隔离：每会话独立锁、独立进度表，并发压缩互不干扰。
 */
export async function handleCompaction(ctx: Plugin.Context, event: CompactionEvent): Promise<void> {
  // 另一个实例已经给出摘要时不要覆盖；同一事件在多个 hook 间共享 result。
  if (event.result !== undefined) return
  // 同一会话同一时间只允许一个实例生成摘要，避免重复模型调用。
  const lockToken = acquireCompactionLock(event.sessionID)
  if (lockToken === undefined) return

  const startedAt = Date.now()
  const stateFlags = { publishedActive: false, failureRecorded: false }

  try {
    const state = await loadState(ctx.storage, event.sessionID)
    const settings = resolveForModel(await loadServerSettings(ctx), event.model)
    const summaryTokens = (text: string): number => priceText(text)
    const windowTokens = await resolveLimit(ctx, event.model, settings.contextLimit, event.sessionID)
    const limits = resolveSummaryLimits(settings, windowTokens)
    const renderOptions = {
      showTimeline: settings.showTimeline,
      showBlockTokens: settings.showBlockTokens,
    }

    const renderInput = (chain: Chain): Pick<State, "blocks" | "pending"> =>
      chain.pending === undefined
        ? { blocks: chain.blocks }
        : { blocks: chain.blocks, pending: chain.pending }

    const renderChain = (chain: Chain): string =>
      renderActiveSummary(event.sessionID, renderInput(chain), renderOptions)

    /** 持久化当前链（支持阶段中途断点落盘，也可在收尾写入最终 phase / error / attempts）。 */
    const save = async (
      chain: Chain,
      phase: CompactionPhase | undefined,
      error: string | undefined,
      attemptsMode?: number | "increment",
    ): Promise<number> => {
      if (!isCompactionLockOwner(event.sessionID, lockToken)) {
        throw new Error("compaction lock lost")
      }
      return stateStore(ctx.storage).transact(event.sessionID, (current) => {
        const pending = chain.pending
        const attempts =
          attemptsMode === "increment"
            ? current.attempts + 1
            : (attemptsMode ?? (error === undefined ? 0 : current.attempts))
        const resolvedPhase = attempts >= MAX_RETRY_ATTEMPTS && error !== undefined ? undefined : phase
        const next: State = {
          blocks: chain.blocks,
          attempts,
          ...(pending === undefined ? {} : { pending, pendingAt: Date.now() }),
          ...(resolvedPhase === undefined ? {} : { phase: resolvedPhase }),
          distillRounds: chain.rounds,
          ...(error === undefined ? {} : { lastError: error, lastErrorAt: Date.now() }),
          ...(error === undefined
            ? { nudgeCount: 0 }
            : {
                ...(current.nudgeBaselineTokens === undefined
                  ? {}
                  : { nudgeBaselineTokens: current.nudgeBaselineTokens }),
                ...(current.nudgeAnchorTokens === undefined ? {} : { nudgeAnchorTokens: current.nudgeAnchorTokens }),
                ...(current.nudgeCount === undefined ? {} : { nudgeCount: current.nudgeCount }),
              }),
        }
        return { next, result: attempts }
      })
    }

    const older = olderMessages(event.messages)
    const transcript = buildTranscript(older)
    // 剔除角色标签行与空工具外壳（{} / []）后若全是空白，说明没有实质内容可压，避免白调模型再报 summary > source。
    const strippedBody = transcript
      .replace(/^\[[^\]]+\]\s*/gm, "")
      .replace(/^(?:USER|ASSISTANT|SYSTEM|TOOL):/gim, "")
      .replace(/^\s*(?:\{\}|\[\])\s*$/gm, "")
      .trim()
    const hasSubstantiveBody = strippedBody.length > 0
    const sourceChars = hasSubstantiveBody ? transcript.length : 0

    let chain: Chain = {
      blocks: state.blocks,
      pending: state.pending,
      rounds: state.distillRounds ?? 0,
    }

    const mergeOnly = state.phase !== undefined && (older.length === 0 || sourceChars < MIN_SOURCE_CHARS)
    const canFoldSource = !mergeOnly && older.length > 0 && sourceChars > MIN_SUMMARY_CHARS
    const needFold = canFoldSource && chain.pending === undefined
    let estimatedStages = estimateTotalStages(
      summaryTokens(renderChain(chain)),
      limits.budgetTokens,
      needFold,
    )
    let completedStages = 0
    let madeProgress = false
    let partialError: string | undefined
    let uncompressible = false
    const stageLog: string[] = []

    const emitProgress = (info: {
      readonly kind: "fold" | "merge"
      readonly fromTier: number
      readonly toTier: number
      readonly sourceCount: number
      readonly stageIndex: number
      readonly note?: string
    }): void => {
      stateFlags.publishedActive = true
      const now = Date.now()
      estimatedStages = Math.max(estimatedStages, info.stageIndex)
      publishCompactionProgress({
        sessionID: event.sessionID,
        active: true,
        kind: info.kind,
        fromTier: info.fromTier,
        toTier: info.toTier,
        sourceCount: info.sourceCount,
        stageIndex: info.stageIndex,
        estimatedStages,
        completedStages,
        stageStartedAt: now,
        startedAt,
        updatedAt: now,
        ...(info.note === undefined ? {} : { note: info.note }),
      })
    }

    // 阶段一：非纯合并续跑且存在足够新原文时，先折入新原文为 T1 并立即断点落盘。
    if (canFoldSource) {
      if (chain.pending !== undefined) {
        // 已有 pending（compress 工具或上次断点留下的未转正块）直接沿用，重置合并轮数。
        chain = { ...chain, rounds: 0 }
      } else {
        emitProgress({
          kind: "fold",
          fromTier: 0,
          toTier: 1,
          sourceCount: older.length,
          stageIndex: completedStages + 1,
        })

        let failure = "unknown"
        const summary = await summarizeInstruction({
          prompt: buildT1Instruction({
            maxChars: limits.blockChars,
            totalChars: limits.totalChars,
            language: settings.summaryLanguage,
            format: settings.summaryFormat,
          }),
          sourceChars,
          maxChars: limits.blockChars,
          generate: sessionGenerator(ctx.session, event.sessionID, {
            ...(event.signal === undefined ? {} : { signal: event.signal }),
            ...(event.generateTimeoutMs === undefined ? {} : { timeoutMs: event.generateTimeoutMs }),
          }),
          format: settings.summaryFormat,
          onFailure: (reason) => {
            failure = reason
          },
        })
        if (summary === undefined) throw new Error(`compression failed: ${failure}`)
        const validation = validateSummary(summary, sourceChars, undefined, limits.blockChars)
        if (!validation.ok) throw new Error(validation.message)

        const range = messageRange(older)
        if (range === undefined) throw new Error("messages are missing ids")

        const pending = createT1Block({
          blocks: chain.blocks,
          summary,
          fromId: range.fromId,
          toId: range.toId,
          sourceChars,
        })

        try {
          await saveTranscriptToIndex(ctx.storage, event.sessionID, pending, older)
        } catch {
          // best effort
        }

        const nextChain: Chain = { ...chain, pending, rounds: 0 }
        // 阶段一成功立刻落盘 checkpoint：先落盘再更新内存进度，哪怕后面多级合并失败，T1 成果也不会丢！
        const intermediatePhase = planT1Phase(
          renderChain(nextChain),
          activeBlocks(nextChain.blocks, nextChain.pending),
          limits.budgetTokens,
        )
        await save(nextChain, intermediatePhase, undefined, 0)
        chain = nextChain
        completedStages += 1
        madeProgress = true
        stageLog.push(`source->${pending.id}(T1)`)
      }
    }

    // 阶段二：只要摘要仍超预算，就在本次 compaction 内连续多级合并（T1→T2→T3...），
    // 每成功一刀立刻断点落盘；遇到失败回收前序成果，遇到无进展立即刹车。
    while (chain.rounds < MAX_DISTILL_ROUNDS) {
      if (event.signal?.aborted) {
        partialError = "compaction aborted"
        break
      }
      if (!refreshCompactionLock(event.sessionID, lockToken)) {
        throw new Error("compaction lock lost")
      }
      const currentSummary = renderChain(chain)
      const beforeTokens = summaryTokens(currentSummary)
      if (beforeTokens <= limits.budgetTokens) break

      const active = activeBlocks(chain.blocks, chain.pending)
      const group = pickMergeGroup(active, settings.recentT1Blocks)
      if (group === undefined) {
        uncompressible = true
        break
      }

      // 已经完成过至少一刀压缩/合并后，若下一刀不得不侵入 recentT1Blocks 保留区，则在本次停止，
      // 保留用户设置的最新 N 个 T1 块不被单次循环顺手吞掉。
      if (madeProgress && settings.recentT1Blocks > 0) {
        const protectedT1Ids = new Set(
          active
            .filter((block) => block.tier === 1)
            .slice(-settings.recentT1Blocks)
            .map((block) => block.id),
        )
        if (group.blocks.some((block) => protectedT1Ids.has(block.id))) {
          break
        }
      }

      const targetTier = Math.min(MAX_TIER, group.tier + 1)
      // 动态修正预估阶段数：当前还超预算，至少还需要本阶段（若超预算 > 2 倍则预估再多一段）。
      const remainingEstimate = beforeTokens > limits.budgetTokens * 2 ? 2 : 1
      estimatedStages = Math.max(estimatedStages, completedStages + remainingEstimate)

      emitProgress({
        kind: "merge",
        fromTier: group.tier,
        toTier: targetTier,
        sourceCount: group.blocks.length,
        stageIndex: completedStages + 1,
      })

      let result: Awaited<ReturnType<typeof distillOnce>>
      try {
        result = await distillOnce({
          ctx,
          sessionID: event.sessionID,
          state: { ...state, blocks: chain.blocks },
          pending: chain.pending,
          budgetTokens: limits.budgetTokens,
          recentT1Blocks: settings.recentT1Blocks,
          distillRounds: chain.rounds,
          summaryBlockChars: limits.blockChars,
          summaryTotalChars: limits.totalChars,
          summaryLanguage: settings.summaryLanguage,
          summaryFormat: settings.summaryFormat,
          showTimeline: settings.showTimeline,
          showBlockTokens: settings.showBlockTokens,
          ...(event.signal === undefined ? {} : { signal: event.signal }),
          ...(event.generateTimeoutMs === undefined ? {} : { generateTimeoutMs: event.generateTimeoutMs }),
        })
      } catch (err) {
        partialError = err instanceof Error ? err.message : String(err)
        break
      }

      if (result.error !== undefined) {
        partialError = result.error
        break
      }

      if (!result.merged) {
        // distillOnce 认为没有可合并内容（预算内或无可合并组），正常收敛。
        break
      }

      const nextChain: Chain = {
        blocks: result.blocks,
        pending: result.pending,
        rounds: result.distillRounds ?? chain.rounds + 1,
      }
      const afterTokens = summaryTokens(renderChain(nextChain))
      const afterCount = activeBlocks(nextChain.blocks, nextChain.pending).length
      const beforeCount = active.length

      // 合并后既没减少 token 也没减少块数：说明已触达物理压缩极限（压不下去），采纳本刀后立即刹车。
      const noShrink =
        afterCount >= beforeCount &&
        (afterTokens >= beforeTokens || (beforeTokens > 0 && afterTokens >= Math.floor(beforeTokens * 0.95)))
      if (noShrink) {
        uncompressible = true
      }

      // 若已触达物理压缩极限，把 distillRounds 顶到 MAX_DISTILL_ROUNDS，防止下轮 auto/trigger 立即重新入队死循环。
      const persistedChain: Chain = uncompressible ? { ...nextChain, rounds: MAX_DISTILL_ROUNDS } : nextChain
      const nextPhase = uncompressible
        ? undefined
        : planT1Phase(
            renderChain(persistedChain),
            activeBlocks(persistedChain.blocks, persistedChain.pending),
            limits.budgetTokens,
          )
      // 每完成一刀先落盘 checkpoint 再推进内存状态，防止下一刀失败时白白丢弃本刀成果。
      await save(persistedChain, nextPhase, undefined, 0)
      chain = persistedChain
      completedStages += 1
      madeProgress = true
      if (chain.pending !== undefined) {
        stageLog.push(`T${group.tier.toString()}x${group.blocks.length.toString()}->${chain.pending.id}(T${chain.pending.tier.toString()})`)
      }

      if (uncompressible || afterTokens <= limits.budgetTokens) break
    }

    // 没有块也没有新原文：留给宿主自己判定「没有可压缩内容」。
    if (chain.blocks.length === 0 && chain.pending === undefined && partialError === undefined) return

    const summary = renderChain(chain)
    const activeAfter = activeBlocks(chain.blocks, chain.pending)

    if (partialError !== undefined) {
      if (madeProgress) {
        // 关键：前序阶段（如阶段 1、2）已经成功并缩小了摘要，但第 3/4 级失败了！
        // 绝不丢弃前序成果：把已缩小的有效摘要正常返回给宿主落成 checkpoint，
        // 同时记录部分失败原因；若仍超预算且未达重试上限才留 phase，否则清掉 phase 刹车。
        const wantRetryPhase =
          chain.rounds < MAX_DISTILL_ROUNDS &&
          planT1Phase(summary, activeAfter, limits.budgetTokens) !== undefined
            ? (2 as const)
            : undefined
        await save(chain, wantRetryPhase, partialError, "increment")
        event.result = {
          summary,
          metadata: {
            stagesCompleted: completedStages,
            stages: stageLog,
            partialError,
          },
        }
        return
      }

      // 第 1 阶段就失败且没有任何新进展：走失败路径，原子递增 attempts 并受 MAX_RETRY_ATTEMPTS 约束，
      // 绝不在抛错前写入 event.result，避免宿主误把旧摘要当成新 checkpoint 落盘。
      await save(chain, 2, partialError, "increment")
      stateFlags.failureRecorded = true
      throw new Error(partialError)
    }

    // 全部阶段正常收敛（预算内 / 达到 MAX_DISTILL_ROUNDS / 已达压缩极限 uncompressible）：
    // 若已达轮数上限或压不下去，清掉 phase 绝不无限重试。
    const finalChain: Chain = uncompressible ? { ...chain, rounds: MAX_DISTILL_ROUNDS } : chain
    const finalPhase =
      uncompressible || finalChain.rounds >= MAX_DISTILL_ROUNDS
        ? undefined
        : planT1Phase(summary, activeAfter, limits.budgetTokens)
    await save(finalChain, finalPhase, undefined, 0)
    event.result = {
      summary,
      metadata: {
        stagesCompleted: completedStages,
        stages: stageLog,
        ...(uncompressible ? { uncompressible: true } : {}),
      },
    }
  } catch (error) {
    if (!stateFlags.failureRecorded && isCompactionLockOwner(event.sessionID, lockToken)) {
      try {
        await stateStore(ctx.storage).transact(event.sessionID, (current) => {
          const nextAttempts = current.attempts + 1
          const nextPhase = nextAttempts >= MAX_RETRY_ATTEMPTS ? undefined : current.phase
          const next: State = {
            blocks: current.blocks,
            attempts: nextAttempts,
            ...(current.pending === undefined ? {} : { pending: current.pending }),
            ...(current.pendingAt === undefined ? {} : { pendingAt: current.pendingAt }),
            ...(nextPhase === undefined ? {} : { phase: nextPhase }),
            ...(current.distillRounds === undefined ? {} : { distillRounds: current.distillRounds }),
            ...(current.nudgeBaselineTokens === undefined ? {} : { nudgeBaselineTokens: current.nudgeBaselineTokens }),
            ...(current.nudgeAnchorTokens === undefined ? {} : { nudgeAnchorTokens: current.nudgeAnchorTokens }),
            ...(current.nudgeCount === undefined ? {} : { nudgeCount: current.nudgeCount }),
            lastError: error instanceof Error ? (error.stack ?? error.message) : String(error),
            lastErrorAt: Date.now(),
          }
          return { next, result: undefined }
        })
      } catch {
        // 存储写入失败不得掩盖原始压缩错误
      }
    }
    throw error
  } finally {
    if (stateFlags.publishedActive && isCompactionLockOwner(event.sessionID, lockToken)) {
      publishCompactionProgress({
        sessionID: event.sessionID,
        active: false,
        kind: "fold",
        fromTier: 0,
        toTier: 1,
        sourceCount: 0,
        stageIndex: 0,
        estimatedStages: 1,
        completedStages: 0,
        stageStartedAt: Date.now(),
        startedAt,
        updatedAt: Date.now(),
      })
    }
    endCompaction(event.sessionID, lockToken)
  }
}
