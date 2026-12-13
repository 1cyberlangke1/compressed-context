import type { Plugin } from "@opencode/plugin"

import { sameLocation, type LocationLike } from "../../shared/location.ts"
import { resolveForModel, triggerTokens } from "../../shared/settings.ts"
import {
  DEFAULT_BUCKET_COEFS,
  estimateCategories,
  totalCategories,
  type BucketCoefs,
  type TokenCategories,
  type ToolDefinitionLike,
} from "../../shared/tokens.ts"
import { calibrationCoefs } from "../calibration.ts"
import { isCompactionInFlight } from "../inflight.ts"
import { eligibleMessages, type MessageLike } from "../select.ts"
import { readSessionSnapshot } from "../session-ownership.ts"
import { loadServerSettings, type ServerSettings } from "../settings.ts"
import { MAX_DISTILL_ROUNDS, type State } from "../state.ts"
import type { ModelRefLike } from "../summarize.ts"
import { buildTranscript } from "../transcript.ts"
import { MIN_SOURCE_CHARS } from "../validate.ts"
import { effectiveLimit, resolveLimit } from "../window-limit.ts"
import {
  armMergePhase,
  blockedByState,
  clearStalePhaseIfWithinBudget,
  mergePossible,
  summaryOverBudget,
} from "./budget.ts"
import { hasSinceCompaction } from "./history.ts"
import { expireStalePendingStorage, recordCompressionFailure } from "./pending.ts"
import {
  cachedPromptTokens,
  promptTokens,
  promptTokensFrom,
  rememberPromptTokens,
  type ContextMessage,
} from "./prompt-tokens.ts"
import { requestCompaction } from "./wait.ts"

export interface AutoInput {
  readonly ctx: Plugin.Context
  readonly sessionID: string
  readonly messages: readonly MessageLike[]
  readonly system: readonly { readonly type: string; readonly text: string }[]
  readonly tools: Readonly<Record<string, ToolDefinitionLike>>
  readonly model: ModelRefLike
  readonly categories?: TokenCategories
  readonly settings?: ServerSettings
  readonly coefs?: BucketCoefs
  readonly session?: { readonly location?: LocationLike }
}

/**
 * 输入：上下文 + sessionID + 状态 + 已合并设置 + 生效窗口 + 系数。
 * 输出：是否已完成本轮决策（true 表示已处理合并链/自动开关关闭，调用方直接返回）。
 * 预期：context 钩子与 step.ended 路径共用同一套摘要超预算与合并链推进逻辑。
 */
async function handleMergeOrDisabled(input: {
  readonly ctx: Plugin.Context
  readonly sessionID: string
  readonly state: State
  readonly settings: ReturnType<typeof resolveForModel>
  readonly limit: number | undefined
  readonly coefs: BucketCoefs
}): Promise<boolean> {
  const overBudget = summaryOverBudget(input.sessionID, input.state, input.settings, input.limit, input.coefs)
  if (input.state.phase !== undefined) {
    if (overBudget && (await hasSinceCompaction(input.ctx, input.sessionID, "content"))) {
      await requestCompaction(input.ctx, input.sessionID)
    } else if (!overBudget) {
      await clearStalePhaseIfWithinBudget(
        input.ctx,
        input.sessionID,
        input.state,
        input.settings,
        input.limit,
        input.coefs,
      )
    }
    return true
  }

  if (!input.settings.autoCompress) return true
  if (
    overBudget &&
    mergePossible(input.state, input.settings.recentT1Blocks) &&
    (input.state.distillRounds ?? 0) < MAX_DISTILL_ROUNDS &&
    (await hasSinceCompaction(input.ctx, input.sessionID, "content"))
  ) {
    await armMergePhase(input.ctx, input.sessionID)
    await requestCompaction(input.ctx, input.sessionID)
    return true
  }
  return false
}

/**
 * 输入：服务端上下文 + 当前请求（可选附带已预计算的 session / settings / coefs / categories）。
 * 输出：无。
 * 预期：只有两件事——已开头的合并链继续跑；开了自动压缩且用量过线时入队。
 *       失败只记 lastError，不关闭自动压缩。
 */
export async function maybeAutoCompress(input: AutoInput): Promise<void> {
  try {
    // 插件按 location 各加载一份：只让会话所属 location 处理，否则会用错项目的设置压别人的会话。
    const session =
      input.session ?? (await readSessionSnapshot(input.ctx, input.sessionID, Number.POSITIVE_INFINITY))
    if (session === undefined || !sameLocation(session.location, input.ctx.location)) return
    if (isCompactionInFlight(input.sessionID)) return

    const state = await expireStalePendingStorage(input.ctx, input.sessionID)
    if (blockedByState(state)) return
    const serverSettings = input.settings ?? (await loadServerSettings(input.ctx))
    const settings = resolveForModel(serverSettings, input.model)
    const coefs = input.coefs ?? (await calibrationCoefs(input.ctx.storage, input.model))
    const limit =
      (await resolveLimit(input.ctx, input.model, settings.contextLimit, input.sessionID)) ??
      (await effectiveLimit(input.ctx.storage, input.sessionID, input.model))

    if (await handleMergeOrDisabled({ ctx: input.ctx, sessionID: input.sessionID, state, settings, limit, coefs })) {
      return
    }
    if (limit === undefined) return
    const estimated =
      input.categories !== undefined
        ? totalCategories(input.categories)
        : totalCategories(
            estimateCategories(
              { system: input.system, tools: input.tools, messages: input.messages },
              coefs,
            ),
          )
    // 真实 usage 缺失时才读一次历史；读到的消息同时供 hasSinceCompaction 复用。
    let sessionMessages: readonly ContextMessage[] | undefined
    let measured = cachedPromptTokens(input.ctx, input.sessionID)
    if (measured === undefined) {
      try {
        sessionMessages = await input.ctx.session.context({ sessionID: input.sessionID })
      } catch {
        sessionMessages = undefined
      }
      if (sessionMessages !== undefined) {
        measured = promptTokensFrom(sessionMessages)
        if (measured !== undefined) {
          rememberPromptTokens(input.ctx, input.sessionID, {
            input: measured,
            cache: { read: 0, write: 0 },
          })
        }
      }
    }
    const total = measured ?? estimated
    const threshold = triggerTokens(settings, limit)
    if (threshold === undefined || total < threshold) return
    if (!(await hasSinceCompaction(input.ctx, input.sessionID, "user", sessionMessages))) return
    const eligible = eligibleMessages(input.messages)
    if (eligible.length === 0) return
    if (buildTranscript(eligible).length < MIN_SOURCE_CHARS) return

    await requestCompaction(input.ctx, input.sessionID)
  } catch (error) {
    await recordCompressionFailure(input.ctx, input.sessionID, error)
  }
}

/**
 * 输入：`session.step.ended` 事件带的 usage + 服务端上下文 + sessionID。
 * 输出：无。
 * 预期：tool loop 的后续 step 不触发 context 钩子，这里是同 turn 内看到 usage 增长的入口。
 *       规则与 context 路径完全一致，只是用量来自事件。
 */
export async function maybeAutoCompressStep(input: {
  readonly ctx: Plugin.Context
  readonly sessionID: string
  readonly tokens: {
    readonly input: number
    readonly cache: { readonly read: number; readonly write: number }
  }
}): Promise<void> {
  try {
    // 插件按 location 各加载一份；只让 session 所属 location 处理。
    const session = await readSessionSnapshot(input.ctx, input.sessionID, Number.POSITIVE_INFINITY)
    if (session === undefined || !sameLocation(session.location, input.ctx.location)) return
    if (isCompactionInFlight(input.sessionID)) return
    rememberPromptTokens(input.ctx, input.sessionID, input.tokens)
    const state = await expireStalePendingStorage(input.ctx, input.sessionID)
    if (blockedByState(state)) return

    const settings = resolveForModel(await loadServerSettings(input.ctx), session.model)
    const coefs =
      session.model === undefined
        ? DEFAULT_BUCKET_COEFS
        : await calibrationCoefs(input.ctx.storage, session.model)
    const effective = await effectiveLimit(input.ctx.storage, input.sessionID, session.model)

    if (
      await handleMergeOrDisabled({
        ctx: input.ctx,
        sessionID: input.sessionID,
        state,
        settings,
        limit: effective,
        coefs,
      })
    ) {
      return
    }
    const threshold = triggerTokens(settings, effective)
    if (threshold === undefined || promptTokens(input.tokens) < threshold) return
    if (!(await hasSinceCompaction(input.ctx, input.sessionID, "user"))) return

    // 入队后同步等压缩落地，对齐 OpenCode 原生压缩的语义。
    await requestCompaction(input.ctx, input.sessionID, {
      blocks: state.blocks.length,
      lastError: state.lastError,
    })
  } catch (error) {
    await recordCompressionFailure(input.ctx, input.sessionID, error)
  }
}
