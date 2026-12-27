/**
 * 上下文分类扫描的内部收集器（桶累加与消息分发）。
 *
 * 输入：system 片段、工具定义表、消息列表。
 * 输出：按类别累计的桶计数与媒体 token（`CharCategories`）。
 * 预期：所有 text / reasoning 归入 text，tool-call 与 tool-result 归入 tool；
 *       只保留最后一个 checkpoint 的 recent，旧 checkpoint 的 recent 不重复累加。
 *       本文件只供 `tokens-context.ts` 内部使用，不经 `tokens.ts` barrel 对外导出。
 */
import { attachmentTokens } from "./media.ts"
import { CHECKPOINT_PREFIX, RECENT_TAG, SUMMARY_TAG, stringify, toolInput, toolResult, toolResultText } from "./parts.ts"
import { emptyBuckets, type BucketCoefs, type BucketCounts, type BucketName } from "./tokens-buckets.ts"
import { utf8ByteLength } from "./tokens-ceiling.ts"
import { bucketize, priceBuckets } from "./tokens-pricing.ts"
import type { ContentPartLike, MessageLike, SystemPartLike, ToolDefinitionLike } from "./tokens-types.ts"

/** 内部累加器：桶计数 + 直接以 token 计的媒体部分 + 原始 UTF-8 字节数（硬顶用）。 */
interface Acc {
  buckets: Record<BucketName, number>
  extra: number
  bytes: number
}

/** 输入：无；输出：空累加器。 */
function emptyAcc(): Acc {
  return { buckets: emptyBuckets(), extra: 0, bytes: 0 }
}

/** 输入：目标桶对象 + 源桶对象；输出：无；预期：展开 13 个固定字段累加，避免热路径 `for..of` 动态查找。 */
function addBuckets(target: Record<BucketName, number>, source: BucketCounts): void {
  target.cjk += source.cjk
  target.latin += source.latin
  target.other += source.other
  target.num += source.num
  target.ws += source.ws
  target.asciiPunct += source.asciiPunct
  target.punctRun += source.punctRun
  target.word2 += source.word2
  target.word35 += source.word35
  target.word68 += source.word68
  target.longChars += source.longChars
  target.camel += source.camel
  target.caps += source.caps
}

/** 输入：目标桶对象 + 源桶对象；输出：无；预期：展开 13 个固定字段覆盖赋值。 */
function assignBuckets(target: Record<BucketName, number>, source: BucketCounts): void {
  target.cjk = source.cjk
  target.latin = source.latin
  target.other = source.other
  target.num = source.num
  target.ws = source.ws
  target.asciiPunct = source.asciiPunct
  target.punctRun = source.punctRun
  target.word2 = source.word2
  target.word35 = source.word35
  target.word68 = source.word68
  target.longChars = source.longChars
  target.camel = source.camel
  target.caps = source.caps
}

/**
 * 输入：累加器 + 文本。
 * 输出：无。
 * 预期：把文本的桶计数原地加进去；同一段 system/工具/消息文本重复估算时直接命中缓存，
 *       不再二次扫描。相加而不是覆盖，checkpoint 的 recent 覆盖逻辑仍由调用方负责。
 */
function addText(acc: Acc, text: string): void {
  if (text.length === 0) return
  addBuckets(acc.buckets, bucketize(text))
  acc.bytes += utf8ByteLength(text)
}

/** 一段文本的桶计数 + UTF-8 字节数（按消息部件对象缓存，避免重复上下文重放时整段重扫兼重算字节）。 */
interface TextContribution {
  readonly text: string
  readonly counts: BucketCounts
  readonly bytes: number
}

/**
 * 按部件对象身份缓存文本贡献，同时比对原文引用防流式原地改写 `part.text` 命中脏值。
 * 预期：WeakMap 随对象被回收自然消失，不需要显式淘汰；checkpoint 部件整体跳过本缓存（在上层拆分）。
 */
const partContributionCache = new WeakMap<object, TextContribution>()

const toolDefCache = new WeakMap<object, { readonly name: string; readonly description: string | undefined; readonly input: unknown; readonly contribution: TextContribution }>()
const toolInputCache = new WeakMap<object, { readonly name: string | undefined; readonly input: unknown; readonly contribution: TextContribution }>()
const toolResultPrimitiveCache = new WeakMap<object, { readonly result: string | number | boolean | null | undefined; readonly contribution: TextContribution }>()

function isPrimitive(value: unknown): boolean {
  return value === null || typeof value !== "object"
}

function cachedToolDefContribution(
  definition: ToolDefinitionLike,
  name: string,
): TextContribution {
  const hit = toolDefCache.get(definition)
  if (
    hit?.name === name &&
    hit.description === definition.description &&
    isPrimitive(definition.input) &&
    hit.input === definition.input
  ) {
    return hit.contribution
  }
  const text = `${name}${definition.description ?? ""}${stringify(definition.input)}`
  if (hit?.contribution.text === text) {
    return hit.contribution
  }
  const contribution: TextContribution = { text, counts: bucketize(text), bytes: utf8ByteLength(text) }
  toolDefCache.set(definition, { name, description: definition.description, input: definition.input, contribution })
  return contribution
}

function cachedToolInputContribution(part: ContentPartLike): TextContribution {
  const rawInput = toolInput(part)
  const hit = toolInputCache.get(part)
  if (hit && hit.name === part.name && isPrimitive(rawInput) && hit.input === rawInput) {
    return hit.contribution
  }
  const text = `${part.name ?? ""}${stringify(rawInput)}`
  if (hit?.contribution.text === text) {
    return hit.contribution
  }
  const contribution: TextContribution = { text, counts: bucketize(text), bytes: utf8ByteLength(text) }
  toolInputCache.set(part, { name: part.name, input: rawInput, contribution })
  return contribution
}

/** 输入：部件对象 + 其文本；输出：该文本的贡献；同一对象且文本未变时零扫描直接复用。 */
function contributionOf(part: object, text: string): TextContribution {
  const hit = partContributionCache.get(part)
  if (hit?.text === text) return hit
  const contribution: TextContribution = { text, counts: bucketize(text), bytes: utf8ByteLength(text) }
  partContributionCache.set(part, contribution)
  return contribution
}

/** 输入：累加器 + 贡献；输出：无；预期：原地累加，与 `addText` 的逐桶相加完全一致。 */
function addContribution(acc: Acc, contribution: TextContribution): void {
  addBuckets(acc.buckets, contribution.counts)
  acc.bytes += contribution.bytes
}

/** 输入：累加器 + 部件对象 + 文本；输出：无；预期：走对象级缓存累加；空文本直接跳过。 */
function addPartText(acc: Acc, part: object, text: string): void {
  if (text.length === 0) return
  addContribution(acc, contributionOf(part, text))
}

/** 输入：累加器 + 直接 token 数；输出：无。 */
function addTokens(acc: Acc, tokens: number): void {
  acc.extra += tokens
}

/** 输入：累加器 + 系数；输出：token 估算。 */
export function accTokens(acc: Acc, coefs: BucketCoefs): number {
  return priceBuckets(acc.buckets, coefs) + acc.extra
}

/** 输入：工具结果里的单个 content 项；输出：无；预期：把字符/媒体计入累加器。 */
function collectToolResultItem(item: unknown, acc: Acc): void {
  if (typeof item === "object" && item !== null) {
    const typed = item as {
      readonly type?: unknown
      readonly text?: unknown
      readonly mime?: string
      readonly media?:
        | {
            readonly mediaType?: string
            readonly durationSeconds?: number
            readonly info?: {
              readonly width?: number
              readonly height?: number
              readonly durationSeconds?: number
            }
            readonly source?: { readonly data?: string | Uint8Array; readonly mediaType?: string }
          }
        | undefined
    }
    if (typed.type === "text" && typeof typed.text === "string") {
      addPartText(acc, item, typed.text)
      return
    }
    if (typed.type === "file") {
      addTokens(acc, attachmentTokens({ mime: typed.mime }))
      return
    }
    if (typed.type === "media") {
      addTokens(
        acc,
        attachmentTokens({
          mime: typed.media?.mediaType ?? typed.media?.source?.mediaType,
          data: typed.media?.source?.data,
          width: typed.media?.info?.width,
          height: typed.media?.info?.height,
          durationSeconds: typed.media?.info?.durationSeconds ?? typed.media?.durationSeconds,
        }),
      )
      return
    }
    addPartText(acc, item, toolResultText(item))
    return
  }
  addText(acc, toolResultText(item))
}

/** 输入：工具结果；输出：无；预期：v2 的 content 数组和旧 result 都能计数；原始值结果按部件缓存避免重复扫描。 */
function collectToolResult(result: unknown, acc: Acc, owner?: object, seen?: WeakSet<object>): void {
  if (Array.isArray(result)) {
    for (const item of result) collectToolResultItem(item, acc)
    return
  }
  if (typeof result === "object" && result !== null) {
    const visited = seen ?? new WeakSet<object>()
    if (visited.has(result)) return
    visited.add(result)
    const typed = result as { readonly content?: unknown; readonly value?: unknown; readonly output?: unknown }
    if (Array.isArray(typed.content)) {
      collectToolResult(typed.content, acc, undefined, visited)
      return
    }
    if (Array.isArray(typed.value)) {
      collectToolResult(typed.value, acc, undefined, visited)
      return
    }
    if (typed.output !== undefined) {
      collectToolResult(typed.output, acc, typed, visited)
      return
    }
  }
  if (
    owner !== undefined &&
    (result === null || result === undefined || typeof result === "string" || typeof result === "number" || typeof result === "boolean")
  ) {
    const hit = toolResultPrimitiveCache.get(owner)
    if (hit !== undefined && hit.result === result) {
      addContribution(acc, hit.contribution)
      return
    }
    const text = toolResultText(result)
    const contribution: TextContribution =
      text.length === 0 ? { text: "", counts: emptyBuckets(), bytes: 0 } : { text, counts: bucketize(text), bytes: utf8ByteLength(text) }
    toolResultPrimitiveCache.set(owner, { result, contribution })
    if (text.length > 0) addContribution(acc, contribution)
    return
  }
  addText(acc, toolResultText(result))
}

/** 按部件对象缓存 checkpoint 拆分结果，同时比对原文引用防原地改写；累加器建成后只读。 */
const checkpointCache = new WeakMap<object, { readonly text: string; readonly summary: Acc; readonly recent: Acc }>()

/**
 * 输入：checkpoint 文本 + 部件对象。
 * 输出：摘要与最近上下文两部分的累加器。
 * 预期：只把 <summary> 计入摘要；<recent-context> 是逐字保留的最近对话，
 *       单独计数，避免把最近上下文误当成摘要；同一部件对象且文本未变时复用拆分结果。
 */
function collectCheckpoint(
  part: object,
  text: string,
): { readonly summary: Acc; readonly recent: Acc } {
  const hit = checkpointCache.get(part)
  if (hit?.text === text) return hit
  const built = collectCheckpointText(text)
  checkpointCache.set(part, { text, ...built })
  return built
}

/**
 * 输入：checkpoint 文本。
 * 输出：摘要与最近上下文两部分的累加器。
 * 预期：只把 <summary> 计入摘要；<recent-context> 是逐字保留的最近对话，
 *       单独计数，避免把最近上下文误当成摘要。
 */
function collectCheckpointText(text: string): { readonly summary: Acc; readonly recent: Acc } {
  const summary = SUMMARY_TAG.exec(text)?.[1]
  const recent = RECENT_TAG.exec(text)?.[1]
  if (summary === undefined && recent === undefined) {
    const all = emptyAcc()
    addText(all, text)
    return { summary: all, recent: emptyAcc() }
  }
  const summaryAcc = emptyAcc()
  const recentAcc = emptyAcc()
  addText(summaryAcc, summary ?? "")
  addText(recentAcc, recent ?? "")
  return { summary: summaryAcc, recent: recentAcc }
}

/** 每类一份累加器。 */
export interface CharCategories {
  readonly system: Acc
  readonly tools: Acc
  readonly tool: Acc
  readonly text: Acc
  readonly recent: Acc
  readonly summaries: Acc
  readonly media: Acc
}
/**
 * 输入：system 片段、工具定义表、消息列表。
 * 输出：按类别累计的桶计数与媒体 token。
 * 预期：所有 text / reasoning 都归入 text；tool-call 与 tool-result 归入 tool；
 *       只保留最后一个 checkpoint 的 recent，旧 checkpoint 的 recent 不重复累加。
 */
export function collectBuckets(input: {
  readonly system: readonly SystemPartLike[]
  readonly tools: Readonly<Record<string, ToolDefinitionLike>>
  readonly messages: readonly MessageLike[]
}): CharCategories {
  const categories: CharCategories = {
    system: emptyAcc(),
    tools: emptyAcc(),
    tool: emptyAcc(),
    text: emptyAcc(),
    recent: emptyAcc(),
    summaries: emptyAcc(),
    media: emptyAcc(),
  }

  for (const part of input.system) {
    if (part.type === "text") addText(categories.system, part.text)
  }

  for (const [name, definition] of Object.entries(input.tools)) {
    addContribution(categories.tools, cachedToolDefContribution(definition, name))
  }

  for (const message of input.messages) {
    const content: readonly ContentPartLike[] = Array.isArray(message.content) ? message.content : []
    let contentHasText = false
    for (const part of content) {
      switch (part.type) {
        case "text": {
          contentHasText = true
          const value = part.text ?? ""
          if (value.trimStart().startsWith(CHECKPOINT_PREFIX)) {
            const checkpoint = collectCheckpoint(part, value)
            addBuckets(categories.summaries.buckets, checkpoint.summary.buckets)
            categories.summaries.extra += checkpoint.summary.extra
            categories.summaries.bytes += checkpoint.summary.bytes
            // 只保留最后一个 checkpoint 的 recent：旧 checkpoint 的 recent 不应再累加。
            assignBuckets(categories.recent.buckets, checkpoint.recent.buckets)
            categories.recent.extra = checkpoint.recent.extra
            categories.recent.bytes = checkpoint.recent.bytes
          } else {
            addPartText(categories.text, part, value)
          }
          break
        }
        case "reasoning": {
          addPartText(categories.text, part, part.text ?? "")
          break
        }
        case "tool-call": {
          addContribution(categories.tool, cachedToolInputContribution(part))
          break
        }
        case "tool-result": {
          collectToolResult(toolResult(part), categories.tool, part)
          break
        }
        case "tool": {
          addContribution(categories.tool, cachedToolInputContribution(part))
          collectToolResult(toolResult(part), categories.tool, part)
          break
        }
        case "compaction": {
          addPartText(categories.summaries, part, part.text ?? "")
          break
        }
        case "file": {
          addTokens(
            categories.media,
            attachmentTokens({
              mime: part.file?.mime,
              data: part.file?.data,
              durationSeconds: part.file?.durationSeconds,
            }),
          )
          break
        }
        case "media": {
          addTokens(
            categories.media,
            attachmentTokens({
              mime: part.media?.mediaType ?? part.media?.source?.mediaType,
              data: part.media?.source?.data,
              width: part.media?.info?.width,
              height: part.media?.info?.height,
              durationSeconds: part.media?.info?.durationSeconds,
            }),
          )
          break
        }
        default: {
          break
        }
      }
    }
    if (!contentHasText && typeof message.text === "string") addPartText(categories.text, message, message.text)
  }

  return categories
}
