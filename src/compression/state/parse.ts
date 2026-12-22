import { toBabelSummary } from "../babel.ts"
import type { Summary, SummaryFields } from "../schema.ts"
import { EMPTY_STATE, MAX_TIER, sourceIdsOf, type Block, type BlockCorrection, type CompactionPhase, type State } from "./types.ts"

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
}

function nonNegFinite(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : undefined
}

/** 输入：存储里的摘要；输出：JSON 摘要字段；形状不合法时 undefined。 */
function parseFields(value: unknown): SummaryFields | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const { title, goal, constraints, decisions, open_items, files, facts, progress } = value as Record<
    string,
    unknown
  >
  if (typeof title !== "string" || typeof goal !== "string") return undefined
  if (
    !isStringArray(constraints) ||
    !isStringArray(decisions) ||
    !isStringArray(open_items) ||
    !isStringArray(files) ||
    !isStringArray(facts)
  ) {
    return undefined
  }
  if (typeof progress !== "object" || progress === null) return undefined
  const { completed, active, blocked } = progress as Record<string, unknown>
  if (!isStringArray(completed) || !isStringArray(active) || !isStringArray(blocked)) return undefined
  return { title, goal, constraints, decisions, progress: { completed, active, blocked }, open_items, files, facts }
}

/** 输入：存储里的摘要；输出：规范摘要；形状不合法时 undefined。 */
function parseSummary(value: unknown): Summary | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const record = value as Record<string, unknown>
  if (record["format"] === "markdown") {
    if (typeof record["title"] !== "string" || typeof record["text"] !== "string") return undefined
    return { format: "markdown", title: record["title"], text: record["text"] }
  }
  if (record["format"] === "babel") {
    if (typeof record["text"] !== "string") return undefined
    return toBabelSummary(
      record["text"],
      typeof record["title"] === "string" ? record["title"] : undefined,
      typeof record["goal"] === "string" ? record["goal"] : undefined,
    )
  }
  if ("format" in record) return undefined
  return parseFields(value)
}

/** 输入：存储里的块；输出：规范块；形状不合法时 undefined。 */
function parseBlock(value: unknown): Block | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const block = value as Record<string, unknown>
  if (typeof block["id"] !== "string") return undefined
  const rawTier = block["tier"]
  // 旧数据可能存着封顶前的 T4/T5：读得进来，统一夹到当前上限。
  if (typeof rawTier !== "number" || !Number.isInteger(rawTier) || rawTier < 1) return undefined
  const tier = Math.min(MAX_TIER, rawTier)
  // 高度字段：新数据叫 height；旧数据叫 depth，读的时候一次性转换。
  const rawHeight = block["height"] ?? block["depth"]
  const height =
    typeof rawHeight === "number" && Number.isInteger(rawHeight) && rawHeight >= 1 ? rawHeight : tier
  if (typeof block["fromId"] !== "string" || typeof block["toId"] !== "string") return undefined
  // 旧版字段 tokensBefore/tokensAfter 继续可读；新字段优先。
  const sourceTokens = nonNegFinite(
    typeof block["sourceTokens"] === "number" ? block["sourceTokens"] : block["tokensBefore"],
  )
  const summaryTokens = nonNegFinite(
    typeof block["summaryTokens"] === "number" ? block["summaryTokens"] : block["tokensAfter"],
  )
  const at = nonNegFinite(block["at"])
  const order = nonNegFinite(block["order"])
  if (
    sourceTokens === undefined ||
    summaryTokens === undefined ||
    at === undefined ||
    order === undefined
  ) {
    return undefined
  }
  const sourceBlockIds = block["sourceBlockIds"]
  if (sourceBlockIds !== undefined && !isStringArray(sourceBlockIds)) return undefined
  const rawRange = block["sourceRange"]
  const sourceRange =
    typeof rawRange === "object" &&
    rawRange !== null &&
    typeof (rawRange as Record<string, unknown>)["first"] === "string" &&
    typeof (rawRange as Record<string, unknown>)["last"] === "string"
      ? {
          first: (rawRange as Record<string, string>)["first"] ?? "",
          last: (rawRange as Record<string, string>)["last"] ?? "",
        }
      : undefined
  if (rawRange !== undefined && sourceRange === undefined) return undefined
  const summary = parseSummary(block["summary"])
  if (summary === undefined) return undefined
  return {
    id: block["id"],
    tier,
    height,
    summary,
    fromId: block["fromId"],
    toId: block["toId"],
    sourceTokens,
    summaryTokens,
    at,
    order,
    ...(sourceBlockIds === undefined ? {} : { sourceBlockIds }),
    ...(sourceRange === undefined ? {} : { sourceRange }),
  }
}

/**
 * 输入：解析后的块 + pending。
 * 输出：sourceTokens 统一为「代表的原始 token 总量」的块。
 * 预期：旧版合并块把子摘要量存进 tokensBefore；这里按 sourceBlockIds 递归求和覆盖。
 *       子块缺失或成环时保留原值，不阻断状态读取。
 */
function normalizeSourceTokens(
  blocks: readonly Block[],
  pending: Block | undefined,
): { blocks: Block[]; pending: Block | undefined } {
  const byId = new Map<string, Block>()
  for (const block of blocks) byId.set(block.id, block)
  if (pending !== undefined) byId.set(pending.id, pending)
  const memo = new Map<string, number>()

  const compute = (block: Block, visiting: Set<string>): { value: number; complete: boolean } => {
    const cached = memo.get(block.id)
    if (cached !== undefined) return { value: cached, complete: true }
    const sources = sourceIdsOf(block)
    if (block.tier === 1 || sources.length === 0) {
      memo.set(block.id, block.sourceTokens)
      return { value: block.sourceTokens, complete: true }
    }
    if (visiting.has(block.id)) return { value: block.sourceTokens, complete: false }
    visiting.add(block.id)
    let total = 0
    let complete = true
    for (const id of sources) {
      const child = byId.get(id)
      if (child === undefined) {
        complete = false
        break
      }
      const res = compute(child, visiting)
      if (!res.complete) {
        complete = false
        break
      }
      total += res.value
    }
    visiting.delete(block.id)
    if (complete) {
      memo.set(block.id, total)
      return { value: total, complete: true }
    }
    return { value: block.sourceTokens, complete: false }
  }

  const normalize = (block: Block): Block => {
    const { value, complete } = compute(block, new Set())
    return !complete || value === block.sourceTokens ? block : { ...block, sourceTokens: value }
  }

  return {
    blocks: blocks.map(normalize),
    pending: pending === undefined ? undefined : normalize(pending),
  }
}

/** 输入：存储里的待合入纠错项；输出：合法纠错记录；形状不合法时 undefined。 */
function parseCorrection(value: unknown): BlockCorrection | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const record = value as Record<string, unknown>
  if (typeof record["blockID"] !== "string" || record["blockID"].length === 0) return undefined
  const baseAt = nonNegFinite(record["baseAt"])
  const summaryTokens = nonNegFinite(record["summaryTokens"])
  const at = nonNegFinite(record["at"])
  if (baseAt === undefined || summaryTokens === undefined || summaryTokens < 1 || at === undefined) {
    return undefined
  }
  const summary = parseSummary(record["summary"])
  if (summary === undefined) return undefined
  return {
    blockID: record["blockID"],
    baseAt,
    summary,
    summaryTokens,
    at,
  }
}

/**
 * 输入：原始待合入纠错数组 + 已落盘块列表。
 * 输出：去重且仅保留指向未合并活跃块的纠错列表。
 * 预期：只校验已落盘 blocks 的合并关系，不校验 uncommitted pending，防止 pending 失败回滚时误丢纠错。
 */
function parsePendingCorrections(raw: unknown, blocks: readonly Block[]): readonly BlockCorrection[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const byId = new Map<string, Block>()
  const consumed = new Set<string>()
  for (const block of blocks) {
    byId.set(block.id, block)
    for (const sourceId of sourceIdsOf(block)) consumed.add(sourceId)
  }
  const deduped = new Map<string, BlockCorrection>()
  for (const item of raw) {
    const parsed = parseCorrection(item)
    if (parsed === undefined) continue
    const target = byId.get(parsed.blockID)
    if (target === undefined || consumed.has(target.id) || target.at !== parsed.baseAt) continue
    deduped.set(parsed.blockID, parsed)
  }
  const list = [...deduped.values()]
  return list.length === 0 ? undefined : list
}

/**
 * 输入：storage 里的原始值。
 * 输出：合法状态；损坏时返回空状态。
 * 预期：不读版本号、不做迁移；坏块直接丢弃。
 */
export function parseState(value: unknown): State {
  if (typeof value !== "object" || value === null) return EMPTY_STATE
  const record = value as Record<string, unknown>
  const parsedBlocks = Array.isArray(record["blocks"])
    ? record["blocks"].map(parseBlock).filter((block): block is Block => block !== undefined)
    : []
  const parsedPending = parseBlock(record["pending"])
  const { blocks, pending } = normalizeSourceTokens(parsedBlocks, parsedPending)
  const pendingCorrections = parsePendingCorrections(record["pendingCorrections"], blocks)
  const attemptsRaw = nonNegFinite(record["attempts"])
  const attempts = attemptsRaw === undefined ? 0 : Math.floor(attemptsRaw)
  const lastError = typeof record["lastError"] === "string" ? record["lastError"] : undefined
  const lastErrorAt = nonNegFinite(record["lastErrorAt"])
  const nudgeBaselineTokens = nonNegFinite(record["nudgeBaselineTokens"])
  const nudgeAnchorTokens = nonNegFinite(record["nudgeAnchorTokens"])
  const nudgeCountRaw = nonNegFinite(record["nudgeCount"])
  const nudgeCount = nudgeCountRaw === undefined ? undefined : Math.floor(nudgeCountRaw)
  const distillRounds =
    typeof record["distillRounds"] === "number" &&
    Number.isInteger(record["distillRounds"]) &&
    record["distillRounds"] >= 0
      ? record["distillRounds"]
      : undefined
  const rawPhase = record["phase"]
  // 旧数据 phase 是 "t2"/"t3" 字符串；新数据是数字目标层级。两者都接受，其余丢弃。
  const phase: CompactionPhase | undefined =
    rawPhase === "t2"
      ? 2
      : rawPhase === "t3"
        ? 3
        : typeof rawPhase === "number" && Number.isInteger(rawPhase) && rawPhase >= 2
          ? rawPhase
          : undefined
  // pendingAt 必须在重载后保留：否则 expireStalePendingStorage 每次读都拿不到原始标记，
  // 会把 pendingAt 重盖成当前时间，超时/悬空兜底永远不触发（手动打断后 pending 死锁的根因）。
  const pendingAt = nonNegFinite(record["pendingAt"])
  return {
    blocks,
    attempts,
    ...(pending === undefined ? {} : { pending }),
    ...(pendingCorrections === undefined ? {} : { pendingCorrections }),
    ...(pendingAt === undefined || pending === undefined ? {} : { pendingAt }),
    ...(lastError === undefined ? {} : { lastError }),
    ...(lastErrorAt === undefined ? {} : { lastErrorAt }),
    ...(nudgeBaselineTokens === undefined ? {} : { nudgeBaselineTokens }),
    ...(nudgeAnchorTokens === undefined ? {} : { nudgeAnchorTokens }),
    ...(nudgeCount === undefined ? {} : { nudgeCount }),
    ...(distillRounds === undefined ? {} : { distillRounds }),
    ...(phase === undefined ? {} : { phase }),
  }
}
