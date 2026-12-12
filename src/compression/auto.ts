import type { Plugin } from "@opencode/plugin"

import { setBounded } from "../shared/bounded.ts"
import { sameLocation, type LocationLike } from "../shared/location.ts"
import { resolveForModel, resolveSummaryLimits, triggerTokens } from "../shared/settings.ts"
import {
  DEFAULT_BUCKET_COEFS,
  estimateCategories,
  priceText,
  totalCategories,
  type BucketCoefs,
  type TokenCategories,
  type ToolDefinitionLike,
} from "../shared/tokens.ts"
import { calibrationCoefs } from "./calibration.ts"
import { endCompactionRequest, isCompactionInFlight, tryBeginCompactionRequest } from "./inflight.ts"
import { pickMergeGroup } from "./distill.ts"
import { NUDGE_PREFIX } from "./nudge.ts"
import { activeBlocks, renderAll } from "./render.ts"
import { eligibleMessages, type MessageLike } from "./select.ts"
import { readSessionSnapshot } from "./session-ownership.ts"
import { loadServerSettings, type ServerSettings } from "./settings.ts"
import {
  MAX_DISTILL_ROUNDS,
  PENDING_TIMEOUT_MS,
  clearPhase,
  commitPending,
  expireStalePending,
  loadState,
  type State,
} from "./state.ts"
import { stateStore } from "./state-store.ts"
import type { ModelRefLike } from "./summarize.ts"
import { buildTranscript } from "./transcript.ts"
import { MIN_SOURCE_CHARS } from "./validate.ts"
import { effectiveLimit, resolveLimit } from "./window-limit.ts"

export { buildNudgeText, maybeNudge, type NudgeInput } from "./nudge.ts"
export { resolveLimit } from "./window-limit.ts"

/**
 * 悬空 pending 的宽限期：interrupted 竞态后钩子的 save 可能比失败事件晚一点点到达，
 * 这里给落盘留一小段窗口，超过才把 pending 转正。远小于 PENDING_TIMEOUT_MS，
 * 让「打断后继续对话」几乎立刻恢复压缩能力。
 */
const ORPHAN_PENDING_GRACE_MS = 15_000

/** 入队后等待压缩完成的最大时长；OpenCode 原生压缩在 step 循环里同步等，这里对齐该语义。 */
export const COMPACTION_WAIT_MS = 5 * 60_000
/** pending 已生成后，等事件转正的额外窗口；事件丢失时不至于卡满 5 分钟。 */
const COMPACTION_COMMIT_WAIT_MS = 10_000
/** 等待轮询初始间隔与上限；早期快检，长等待轻度退避以减少无效存储读取。 */
const COMPACTION_POLL_INITIAL_MS = 150
const COMPACTION_POLL_MAX_MS = 400
/** 钩子从头到尾未接手时的放行判定时长。 */
const COMPACTION_HANDOFF_GRACE_MS = 600

/** 窗口小于这个值时不判摘要预算：`physical = window - reserve` 会退化成 0/1，压不进去也判不准。 */
const MIN_SUMMARY_WINDOW_TOKENS = 10_000

/**
 * 输入：服务端上下文 + sessionID + 入队前的 state 快照。
 * 输出：无。
 * 预期：阻塞直到该次 compaction 落地——blocks 增多、lastError 出现或变化、或等待超时。
 *       超时不抛错，放行请求；失败由调用方的 catch 记进 lastError。
 */
export async function waitForCompaction(
  ctx: Plugin.Context,
  sessionID: string,
  before: { blocks: number; lastError: string | undefined },
): Promise<void> {
  const started = Date.now()
  const deadline = started + COMPACTION_WAIT_MS
  let pendingSince: number | undefined
  let sawInFlight = false
  let pollMs = COMPACTION_POLL_INITIAL_MS
  while (Date.now() < deadline) {
    const state = await loadState(ctx.storage, sessionID)
    const settled = state.blocks.length > before.blocks
    const failed = state.lastError !== undefined && state.lastError !== before.lastError
    if (settled || failed) {
      // 钩子的 finally 可能还没清 in-flight；等它清掉再放行。
      while (isCompactionInFlight(sessionID) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, COMPACTION_POLL_INITIAL_MS))
      }
      return
    }
    if (isCompactionInFlight(sessionID)) {
      sawInFlight = true
    } else if (!sawInFlight && Date.now() - started > COMPACTION_HANDOFF_GRACE_MS) {
      // 钩子从头到尾没接手（宿主拒绝空压缩、别的实例已处理）：立刻放行，
      // 否则会占着发起权、并把该会话的事件队列串行阻塞 5 分钟。
      return
    }
    if (state.pending !== undefined) {
      pendingSince ??= Date.now()
      if (Date.now() - pendingSince > COMPACTION_COMMIT_WAIT_MS) return
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs))
    if (sawInFlight) pollMs = Math.min(COMPACTION_POLL_MAX_MS, pollMs + 50)
  }
}

/**
 * 输入：会话状态。
 * 输出：本轮是否必须跳过。
 * 预期：只有「已经有一刀在路上」才跳过。失败次数不关闭自动压缩——和 OpenCode 自身一致，
 *       下一次请求用量仍在阈值上就自然再触发一次。
 */
function blockedByState(state: State): boolean {
  if (state.pending !== undefined) {
    const marked = state.pendingAt
    return marked === undefined || Date.now() - marked < PENDING_TIMEOUT_MS
  }
  return false
}

/**
 * 输入：会话状态 + 合并后的设置 + 生效窗口 + 桶系数。
 * 输出：摘要链是否超过 token 预算。
 * 预期：窗口未知或过小时无法比较，直接返回 false。
 */
function summaryOverBudget(
  state: State,
  settings: ReturnType<typeof resolveForModel>,
  windowTokens: number | undefined,
  coefs: BucketCoefs = DEFAULT_BUCKET_COEFS,
): boolean {
  if (windowTokens === undefined) return false
  const limits = resolveSummaryLimits(settings, windowTokens)
  // 窗口本身小于预留区时预算没有意义（budget 会退化成 1），继续入队只会每轮白压 8 刀。
  if (windowTokens <= MIN_SUMMARY_WINDOW_TOKENS) return false
  const summary = renderAll(state.blocks, state.pending, {
    showTimeline: settings.showTimeline,
    showBlockTokens: settings.showBlockTokens,
  })
  return priceText(summary, coefs) > limits.budgetTokens
}

/**
 * 输入：状态 + 保留区设置。
 * 输出：是否还有可合并的块。
 * 预期：判定必须与 distillOnce 选组逻辑同源（pickMergeGroup）。
 */
function mergePossible(state: State, recentT1Blocks: number): boolean {
  return pickMergeGroup(activeBlocks(state.blocks, state.pending), recentT1Blocks) !== undefined
}

/**
 * 输入：插件上下文 + sessionID。
 * 输出：phase 为空时补上「下一层 = 2」；已有 pending 或已有 phase 时不动。
 */
async function armMergePhase(ctx: Plugin.Context, sessionID: string): Promise<void> {
  await stateStore(ctx.storage).transact(sessionID, (current) =>
    current.phase !== undefined || current.pending !== undefined
      ? { result: undefined }
      : { next: { ...current, phase: 2 }, result: undefined },
  )
}

/**
 * 输入：插件上下文 + sessionID + 状态 + 设置 + 窗口 + 系数。
 * 输出：无。
 * 预期：摘要回到预算内时清掉残留的 phase，避免每个请求都入队一次压缩。
 */
async function clearStalePhaseIfWithinBudget(
  ctx: Plugin.Context,
  sessionID: string,
  state: State,
  settings: ReturnType<typeof resolveForModel>,
  windowTokens: number | undefined,
  coefs: BucketCoefs,
): Promise<void> {
  if (summaryOverBudget(state, settings, windowTokens, coefs)) return
  await stateStore(ctx.storage).transact(sessionID, (current) => {
    if (current.phase === undefined) return { result: undefined }
    return { next: clearPhase(current), result: undefined }
  })
}

/**
 * 输入：一条 session 消息。
 * 输出：它的正文。
 * 预期：不同版本把正文放在 `text` 或 `content[].text`，两种都要认；都没有就返回空串，绝不抛错。
 */
function messageTextOf(message: unknown): string {
  if (typeof message !== "object" || message === null) return ""
  const record = message as Record<string, unknown>
  const direct = record["text"]
  if (typeof direct === "string") return direct
  const content = record["content"]
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => {
      if (typeof part !== "object" || part === null) return ""
      const text = (part as Record<string, unknown>)["text"]
      return typeof text === "string" ? text : ""
    })
    .join("")
}

/**
 * 输入：插件上下文 + sessionID + 判定模式（`user`：新用户消息；`content`：任意可压新内容）
 *       + 可选已读取的消息列表。
 * 输出：最近一次 completed compaction 之后是否满足条件。
 * 预期：没有 compaction 或读不到历史时返回 true；过滤掉本插件自己注入的提醒消息。
 *       调用方已读取历史时直接复用，避免同一轮重复调用 session.context。
 */
async function hasSinceCompaction(
  ctx: Plugin.Context,
  sessionID: string,
  mode: "user" | "content",
  cachedMessages?: readonly ContextMessage[],
): Promise<boolean> {
  try {
    const messages = cachedMessages ?? (await ctx.session.context({ sessionID }))
    let latest = -1
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]
      if (message?.type === "compaction" && message.status === "completed") latest = index
    }
    if (latest < 0) return true
    for (let index = latest + 1; index < messages.length; index += 1) {
      const message = messages[index]
      if (message === undefined) continue
      if (mode === "user") {
        if (message.type !== "user") continue
        const text = messageTextOf(message).trim()
        if (text.length > 0 && !text.startsWith(NUDGE_PREFIX)) return true
      } else {
        if (message.type === "compaction") continue
        if (messageTextOf(message).trim().length > 0) return true
        const content = (message as { readonly content?: unknown }).content
        if (Array.isArray(content) && content.length > 0) return true
      }
    }
    return false
  } catch {
    return true
  }
}

/**
 * 输入：插件上下文 + sessionID。
 * 输出：过期/悬空兜底后的最新状态。
 * 预期：两类 pending 兜底转正——超时（PENDING_TIMEOUT_MS）与非在途无错误的悬空 pending。
 */
async function expireStalePendingStorage(ctx: Plugin.Context, sessionID: string): Promise<State> {
  const state = await loadState(ctx.storage, sessionID)
  const now = Date.now()
  const expired = expireStalePending(state, now)
  const orphan =
    expired.pending !== undefined &&
    expired.pendingAt !== undefined &&
    !isCompactionInFlight(sessionID) &&
    expired.lastError === undefined &&
    now - expired.pendingAt >= ORPHAN_PENDING_GRACE_MS
  if (!orphan && expired === state) return state
  await stateStore(ctx.storage).transact(sessionID, (current) => {
    const next = expireStalePending(current, now)
    if (
      next.pending !== undefined &&
      next.pendingAt !== undefined &&
      !isCompactionInFlight(sessionID) &&
      next.lastError === undefined &&
      now - next.pendingAt >= ORPHAN_PENDING_GRACE_MS
    ) {
      return { next: commitPending(next), result: undefined }
    }
    return { next, result: undefined }
  })
  return loadState(ctx.storage, sessionID)
}

/**
 * 输入：插件上下文 + sessionID + 捕获到的错误。
 * 输出：无。
 * 预期：只记录 lastError，不计数、不关闭自动压缩；写状态失败时忽略，避免掩盖原始错误。
 */
async function recordCompressionFailure(
  ctx: Plugin.Context,
  sessionID: string,
  error: unknown,
): Promise<void> {
  try {
    // 压缩钩子自己会记录真实错误；它运行期间不要让等待超时之类的错误覆盖。
    if (isCompactionInFlight(sessionID)) return
    await stateStore(ctx.storage).transact(sessionID, (current) => ({
      next: { ...current, lastError: String(error) },
      result: undefined,
    }))
  } catch {
    // best effort
  }
}

/** 单个 assistant 的真实 prompt 大小；output/reasoning 不属于本轮输入。 */
function promptTokens(tokens: {
  readonly input: number
  readonly cache: { readonly read: number; readonly write: number }
}): number {
  return tokens.input + tokens.cache.read + tokens.cache.write
}

/** 每个插件实例最近一次 step 的真实 prompt token；避免每次 context 都读整段历史。 */
const promptTokenCache = new WeakMap<Plugin.Context, Map<string, number>>()

/** 单实例最多缓存多少个会话；超出按插入顺序淘汰。 */
const PROMPT_TOKEN_CACHE_MAX = 128

/** session.context 单条消息的最小类型。 */
type ContextMessage = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]

/** 输入：插件上下文；输出：该实例的 prompt token 缓存。 */
function promptTokenMap(ctx: Plugin.Context): Map<string, number> {
  let map = promptTokenCache.get(ctx)
  if (map === undefined) {
    map = new Map<string, number>()
    promptTokenCache.set(ctx, map)
  }
  return map
}

/** 输入：插件上下文 + 会话 + 本次真实 tokens；输出：无；预期：有正 prompt 时更新并限量。 */
export function rememberPromptTokens(
  ctx: Plugin.Context,
  sessionID: string,
  tokens: {
    readonly input: number
    readonly cache: { readonly read: number; readonly write: number }
  },
): void {
  const total = promptTokens(tokens)
  if (total <= 0) return
  setBounded(promptTokenMap(ctx), sessionID, total, PROMPT_TOKEN_CACHE_MAX)
}

/** 输入：插件上下文 + 会话；输出：缓存的真实 prompt token；没有时 undefined。 */
export function cachedPromptTokens(ctx: Plugin.Context, sessionID: string): number | undefined {
  return promptTokenCache.get(ctx)?.get(sessionID)
}

/** 输入：会话消息列表；输出：最后一条带正 usage 的 assistant prompt token。 */
function promptTokensFrom(messages: readonly ContextMessage[]): number | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.type !== "assistant" || message.tokens === undefined) continue
    const total = promptTokens(message.tokens)
    if (total > 0) return total
  }
  return undefined
}

/** 输入：插件上下文 + 会话；输出：无；预期：会话删除或压缩后丢掉过期真实值。 */
export function forgetPromptTokens(ctx: Plugin.Context, sessionID: string): void {
  promptTokenCache.get(ctx)?.delete(sessionID)
}

/**
 * 输入：服务端上下文 + sessionID + 可选已读取的消息列表。
 * 输出：最后一个 assistant 的真实 prompt token；没有 usage 时 undefined。
 * 预期：优先用 step 事件缓存的真实值；调用方已读取历史时复用同一份消息，避免同轮重复 RPC。
 */
export async function measuredPromptTokens(
  ctx: Plugin.Context,
  sessionID: string,
  messages?: readonly ContextMessage[],
): Promise<number | undefined> {
  const cached = cachedPromptTokens(ctx, sessionID)
  if (cached !== undefined) return cached
  try {
    const list = messages ?? (await ctx.session.context({ sessionID }))
    const total = promptTokensFrom(list)
    if (total !== undefined) rememberPromptTokens(ctx, sessionID, { input: total, cache: { read: 0, write: 0 } })
    return total
  } catch {
    // 没有 session.context 或 provider 没返回 usage：调用方回退到估算
  }
  return undefined
}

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
 * 输入：服务端上下文 + sessionID + 可选压缩前快照。
 * 输出：是否真的发起了 compaction。
 * 预期：抢到发起权才入队；失败原样抛给调用方记录，finally 一定释放发起权。
 */
async function requestCompaction(
  ctx: Plugin.Context,
  sessionID: string,
  before?: { blocks: number; lastError: string | undefined },
): Promise<boolean> {
  if (!tryBeginCompactionRequest(sessionID)) return false
  try {
    await ctx.session.compact({ sessionID })
    if (before !== undefined) await waitForCompaction(ctx, sessionID, before)
    return true
  } finally {
    endCompactionRequest(sessionID)
  }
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
  const overBudget = summaryOverBudget(input.state, input.settings, input.limit, input.coefs)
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
