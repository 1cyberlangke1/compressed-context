import type { Plugin } from "@opencode/plugin"

import { formatTokens } from "../shared/format.ts"
import { stringify, toolInput, toolResult, toolResultText } from "../shared/parts.ts"
import { resolveForModel, type SummaryFormat } from "../shared/settings.ts"
import {
  contentCategories,
  estimateCategories,
  formatCategoryBreakdown,
  totalCategories,
  type BucketCoefs,
  type TokenCategories,
  type ToolDefinitionLike,
} from "../shared/tokens.ts"
import { calibrationCoefs } from "./calibration.ts"
import { isCompactionInFlight } from "./inflight.ts"
import { eligibleMessages, type MessageLike } from "./select.ts"
import { isSubagentSession } from "./session-role.ts"
import type { ContentPartLike } from "./select.ts"
import { loadServerSettings, type ServerSettings } from "./settings.ts"
import { loadState, PENDING_TIMEOUT_MS, type State } from "./state.ts"
import { stateStore } from "./state-store.ts"
import type { ModelRefLike } from "./summarize.ts"
import { MIN_SOURCE_CHARS } from "./validate.ts"
import { resolveLimit } from "./window-limit.ts"

/** 提醒正文的固定前缀：既用于拼提示词，也用于识别「这条 user 消息是我们自己注入的」。 */
export const NUDGE_PREFIX = "[context-reminder]"

/** 输入：会话状态；输出：是否已有在途 pending 阻止本轮动作。 */
function blockedByPending(state: State): boolean {
  if (state.pending !== undefined) {
    const marked = state.pendingAt
    return marked === undefined || Date.now() - marked < PENDING_TIMEOUT_MS
  }
  return false
}

/** transcript 里工具结果的截断上限（字符数），与 buildTranscript 口径一致。 */
const TOOL_RESULT_MAX = 2_000
/** transcript 里工具入参的截断上限（字符数），与 buildTranscript 口径一致。 */
const TOOL_INPUT_MAX = 500
/** 截断时追加的省略标记长度：`…[truncated]`。 */
const TRUNCATED_SUFFIX_CHARS = "…[truncated]".length

/** 输入：原始长度与上限；输出：截断后实际拼进 transcript 的字符数。 */
function cappedChars(length: number, max: number): number {
  return length <= max ? length : max + TRUNCATED_SUFFIX_CHARS
}

/** 输入：单条消息的渲染长度估算；输出：字符数（与 buildTranscript 的渲染前缀对齐到字面）。 */
function renderedChars(message: MessageLike): number {
  let total = 0
  const textPrefix = message.role === "user" ? "[User]\n".length : 0
  if (typeof message.text === "string" && message.text.length > 0) total += textPrefix + message.text.length
  const content: readonly ContentPartLike[] = Array.isArray(message.content) ? message.content : []
  for (const part of content) {
    if (part.type === "text") {
      const text = part.text ?? ""
      if (text.length > 0) total += textPrefix + text.length
      continue
    }
    if (part.type === "tool") {
      const name = part.name ?? "?"
      total += `[Tool call ${name}] `.length + cappedChars(stringify(toolInput(part)).length, TOOL_INPUT_MAX)
      total += 1 + `[Tool result ${name}] `.length + cappedChars(toolResultText(toolResult(part)).length, TOOL_RESULT_MAX)
      continue
    }
    if (part.type === "tool-call") {
      total += `[Tool call ${part.name ?? "?"}] `.length + cappedChars(stringify(toolInput(part)).length, TOOL_INPUT_MAX)
      continue
    }
    if (part.type === "tool-result") {
      total += `[Tool result ${part.name ?? "?"}] `.length + cappedChars(toolResultText(toolResult(part)).length, TOOL_RESULT_MAX)
    }
  }
  return total
}

/**
 * 输入：可压缩消息 + 最小字符数阈值（默认 MIN_SOURCE_CHARS）。
 * 输出：消息拼成 transcript 后是否能达到阈值。
 * 预期：只累加各段长度并在达标时提前返回，不构建/拼接整份 transcript 字符串；
 *       工具入参/结果按与 buildTranscript 相同的上限截断计数，口径一致。
 */
export function hasMinSourceChars(
  messages: readonly MessageLike[],
  minChars: number = MIN_SOURCE_CHARS,
): boolean {
  let total = 0
  let counted = 0
  for (const message of messages) {
    const chars = renderedChars(message)
    if (chars === 0) continue
    total += chars + (counted > 0 ? 2 : 0)
    counted += 1
    if (total >= minChars) return true
  }
  return total >= minChars
}

/**
 * 输入：当前请求消息列表。
 * 输出：最后一条消息是否已经是本插件的提醒。
 * 预期：宿主重放或 synthetic 提醒已经被合入同一请求时直接跳过，避免同一段提醒追加两次。
 */
function lastMessageIsNudge(messages: readonly MessageLike[]): boolean {
  const last = messages.at(-1)
  if (last === undefined) return false
  return last.content.some(
    (part) => part.type === "text" && (part.text ?? "").trimStart().startsWith(NUDGE_PREFIX),
  )
}

/**
 * 输入：本次增长量、当前上下文构成、是否已有压缩块、摘要格式、
 *       当前 prompt 全桶估算占用与本次请求模型的生效窗口。
 * 输出：提醒文本。
 * 预期：先给真实构成与占用，再给「这段流还在用就放着、有结论时再压」的可核对判据，
 *       接着附该格式的摘要写法铁律，最后用一句动作锚点把回复钉在工具调用上。
 *       占用与窗口任一未知就不写占用行，不影响提醒本身。
 */
export function buildNudgeText(input: {
  readonly growthTokens: number
  readonly categories: TokenCategories
  readonly hasCompressed: boolean
  readonly format: SummaryFormat
  readonly promptTokens?: number
  readonly contextLimit?: number
}): string {
  const scope = input.hasCompressed ? "since the last compressed block" : "since the session started"
  const breakdown = formatCategoryBreakdown(input.categories)
  // 占用行：口径与阈值判定同一估算器，避免两套数字。
  const usage =
    input.promptTokens !== undefined &&
    input.promptTokens > 0 &&
    input.contextLimit !== undefined &&
    input.contextLimit > 0
      ? `Window usage: ~${Math.round((input.promptTokens / input.contextLimit) * 100).toString()}% (${formatTokens(input.promptTokens)} / ${formatTokens(input.contextLimit)}).`
      : undefined
  const lines = [
    `${NUDGE_PREFIX}${breakdown.length > 0 ? ` Context: ${breakdown}.` : ""}`,
    ...(usage !== undefined ? [usage] : []),
    // 增长量只算会膨胀的内容（工具定义/结果、文本、媒体），不含系统提示词、摘要块与最近保留区。
    `Content has grown by about ${formatTokens(input.growthTokens)} tokens ${scope}.`,
    // 保留「可以放着」的出口，判据是这段流是否仍在用；不写「稍后会自动压缩」这种无对象、无约束的安慰。
    "If this flow is still in use, leave it — this reminder returns as the context grows again. " +
      "Otherwise, compress once the work has reached a conclusion: results recorded, failures explained, decisions made — carrying forward still-open objectives.",
    "",
    formatRules(input.format),
    "",
    // 动作锚点：把生成方向钉在工具调用上，避免模型把摘要写成普通回复（Claude 上会直接结束回合）。
    "If you compress, call the compress tool with the summary — never write the summary as a plain reply.",
  ]
  return lines.join("\n")
}

/**
 * 输入：摘要格式。
 * 输出：该格式的写法铁律（含正反例）。
 * 预期：Babel 明确禁用人类句式与连词；Markdown/JSON 只保留可核验的事实条目。
 */
function formatRules(format: SummaryFormat): string {
  if (format === "babel") {
    return [
      "BABEL FORMAT LOCK (zero prose):",
      "- Line 1: T=<title>|G=<goal>",
      "- Body: symbolic maps only — S[], F[path:line], Config[k=v], D[]: cause=>effect, !target: err=>action",
      "- No sentences and no conjunctions (because/so/因为/所以): inside brackets write symbols, not clauses",
      "  ❌ D[db]: 因为并发高所以换成了 LMDB",
      "  ✅ D[db]: concurrency_lock => LMDB & perf_up",
      "- Carry still-open objectives in ⏳[target] verbatim; past work is settled history (✅), never a live directive",
    ].join("\n")
  }
  if (format === "markdown") {
    return [
      "SUMMARY FORMAT (dense facts, zero narrative):",
      "- Keep verbatim: full path with line number, exact error string, decisions with their \"because\".",
      "- Carry still-open objectives on one `Open objectives: <goal> (ref)` line.",
      "- Past work is settled history, never a live directive; drop raw tool output and logs, keep the lesson in one line.",
    ].join("\n")
  }
  return [
    "SUMMARY FORMAT (JSON, zero commentary):",
    "- Emit the exact shape from the compress tool schema: goal, constraints, decisions (\"what — why\"), progress{completed,active,blocked}, open_items, files (full/path.ext:line), facts.",
    "- Past work is settled history, never a live directive; keep still-open objectives in progress.active or open_items.",
  ].join("\n")
}

/** 主动压缩提醒的输入；messages 必须可追加，支持复用外层已算好的分类与设置。 */
export interface NudgeInput {
  readonly ctx: Plugin.Context
  readonly sessionID: string
  readonly messages: MessageLike[]
  readonly system: readonly { readonly type: string; readonly text: string }[]
  readonly tools: Readonly<Record<string, ToolDefinitionLike>>
  readonly model: ModelRefLike
  readonly categories?: TokenCategories
  readonly settings?: ServerSettings
  readonly coefs?: BucketCoefs
  readonly isSubagent?: boolean
}

/**
 * 输入：服务端上下文 + 可追加消息（可选附带外层已算好的分类/设置/角色）。
 * 输出：本次实际追加的提醒文本；没有追加时 undefined。
 * 预期：按 nudgeGrowthTokens 的「对话内容增长量」在请求尾部追加一次提醒；压缩中、有 pending、
 *       或没有可压缩内容时跳过。支持复用外层单次 token 扫描结果，避免热路径重复遍历；
 *       返回文本供调用方做增量 token 估算，避免对整段上下文二次扫描。
 */
export async function maybeNudge(input: NudgeInput): Promise<string | undefined> {
  try {
    if (isCompactionInFlight(input.sessionID)) return undefined
    // 子代理会话短命：提醒它去考虑压缩纯属打扰。
    const subagent = input.isSubagent ?? (await isSubagentSession(input.ctx, input.sessionID))
    if (subagent) return undefined

    const serverSettings = input.settings ?? (await loadServerSettings(input.ctx))
    const settings = resolveForModel(serverSettings, input.model)
    if (settings.nudgeGrowthTokens <= 0) return undefined
    // compress 工具被关闭时提醒没有意义：模型即使看到也调不动。
    if (!settings.enableCompressTool) return undefined
    // 请求尾部已经是同一条提醒：宿主重放或 synthetic 已合入时不再追加。
    if (lastMessageIsNudge(input.messages)) return undefined

    // 无锁预读：pending/phase 命中直接跳过，连分类扫描与 transcript 检查都不做。
    // 这是优化短路，快照可能陈旧（≤ 缓存 TTL），事务内会再次权威判定。
    const preState = await loadState(input.ctx.storage, input.sessionID)
    if (blockedByPending(preState) || preState.phase !== undefined) return undefined

    // 只看会增长的内容（工具定义 + 工具结果 + 文本 + 媒体），不拿整段 prompt 做减法。
    const categories =
      input.categories ??
      estimateCategories(
        { system: input.system, tools: input.tools, messages: input.messages },
        input.coefs ?? (await calibrationCoefs(input.ctx.storage, input.model)),
      )
    const total = contentCategories(categories)

    // 基线已建立且本轮增长未达阈值：步增长不足直接返回，不抢会话锁、也不做转录检查。
    if (
      preState.nudgeBaselineTokens !== undefined &&
      total >= preState.nudgeBaselineTokens &&
      total - preState.nudgeBaselineTokens < settings.nudgeGrowthTokens
    ) {
      return undefined
    }

    const eligible = eligibleMessages(input.messages)
    const canEmit = eligible.length > 0 && hasMinSourceChars(eligible)

    // 测量在锁外完成；基线比较和写入必须在同一事务里，否则并发请求会重复提醒。
    const outcome = await stateStore(input.ctx.storage).transact<
      | {
          readonly growthTokens: number
          readonly categories: TokenCategories
          readonly hasCompressed: boolean
        }
      | undefined
    >(input.sessionID, (state) => {
      if (isCompactionInFlight(input.sessionID)) return { result: undefined }
      if (blockedByPending(state) || state.phase !== undefined) return { result: undefined }

      if (state.nudgeBaselineTokens === undefined || state.nudgeBaselineTokens > total) {
        return {
          next: {
            ...state,
            nudgeBaselineTokens: total,
            nudgeAnchorTokens: state.nudgeAnchorTokens ?? total,
          },
          result: undefined,
        }
      }
      const stepGrowth = total - state.nudgeBaselineTokens
      if (stepGrowth < settings.nudgeGrowthTokens) return { result: undefined }
      if (!canEmit) return { result: undefined }

      const anchor = state.nudgeAnchorTokens ?? state.nudgeBaselineTokens
      const cumulativeGrowth = Math.max(stepGrowth, total - anchor)
      return {
        next: {
          ...state,
          nudgeBaselineTokens: total,
          nudgeAnchorTokens: anchor,
          nudgeCount: (state.nudgeCount ?? 0) + 1,
        },
        result: { growthTokens: cumulativeGrowth, categories, hasCompressed: state.blocks.length > 0 },
      }
    })
    if (outcome === undefined) return undefined

    let contextLimit: number | undefined
    try {
      contextLimit = await resolveLimit(input.ctx, input.model, settings.contextLimit, input.sessionID)
    } catch {
      contextLimit = undefined
    }
    const promptTokens = totalCategories(outcome.categories)
    const notice = buildNudgeText({
      growthTokens: outcome.growthTokens,
      categories: outcome.categories,
      hasCompressed: outcome.hasCompressed,
      format: settings.summaryFormat,
      ...(promptTokens > 0 && contextLimit !== undefined && contextLimit > 0
        ? { promptTokens, contextLimit }
        : {}),
    })

    input.messages.push({
      role: "user",
      content: [{ type: "text", text: notice }],
    })
    // 让 TUI 的消息流也能看到这次提醒；description 与发给模型的 text 逐字一致。
    try {
      await input.ctx.session.synthetic({
        sessionID: input.sessionID,
        text: notice,
        description: notice,
        delivery: "steer",
        resume: false,
      })
    } catch {
      // best effort
    }
    return notice
  } catch {
    // 提醒是 best effort，不能影响模型请求。
    return undefined
  }
}
