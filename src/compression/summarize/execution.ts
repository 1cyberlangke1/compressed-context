import type { SummaryFormat } from "../../shared/settings.ts"
import { splitBabelCandidate, toBabelSummary } from "../babel.ts"
import { toSummary } from "../normalize.ts"
import type { Summary } from "../schema.ts"
import { MIN_SUMMARY_CHARS, minSummaryChars, validateSummary } from "../validate.ts"
import { decodeMarkdownSummary, parseJsonSafe, splitCandidate, splitMarkdownCandidate } from "./decode.ts"
import { formatName } from "./prompts.ts"
import type { GenerateLike, ModelRefLike, SessionGenerateLike, SummaryChoiceCandidate } from "./types.ts"

/** 摘要/合并调用遇到坏格式时的尝试次数；真实模型偶尔会漏 candidate 或 goal。 */
const SUMMARY_ATTEMPTS = 3

/** 单次摘要生成默认超时（3 分钟）：防止底层模型流式卡死把会话锁住 30 分钟。 */
export const DEFAULT_GENERATE_TIMEOUT_MS = 180_000

/** 输入：Promise + 超时毫秒数 + 可选 AbortSignal；输出：带超时与取消保护的 Promise。 */
async function withTimeoutAndAbort<T>(
  work: () => Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw new Error("compaction aborted")
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      fn()
    }
    const onAbort = (): void => {
      finish(() => {
        reject(new Error("compaction aborted"))
      })
    }
    const timer =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            finish(() => {
              reject(new Error(`session.generate timed out after ${timeoutMs.toString()}ms`))
            })
          }, timeoutMs)
        : undefined
    if (timer !== undefined && typeof timer.unref === "function") {
      timer.unref()
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    Promise.resolve()
      .then(work)
      .then(
        (value) => {
          finish(() => {
            resolve(value)
          })
        },
        (error: unknown) => {
          finish(() => {
            reject(error instanceof Error ? error : new Error(String(error)))
          })
        },
      )
  })
}

/** 输入：session 生成入口 + sessionID + 可选超时/取消信号；输出：只追加指令、复用会话前缀的 GenerateLike。 */
export function sessionGenerator(
  session: SessionGenerateLike,
  sessionID: string,
  options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
): GenerateLike {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_GENERATE_TIMEOUT_MS
  const signal = options?.signal
  return {
    text: async ({ prompt }) => {
      const response: unknown = await withTimeoutAndAbort(
        () => session.generate({ sessionID, prompt }),
        timeoutMs,
        signal,
      )
      if (
        response === null ||
        response === undefined ||
        typeof response !== "object" ||
        !("text" in response) ||
        typeof (response as { text?: unknown }).text !== "string"
      ) {
        throw new Error("session.generate returned no text")
      }
      return { text: (response as { text: string }).text }
    },
  }
}

/**
 * 输入：prompt + 生成器 + 可选模型 + 失败上报。
 * 输出：模型的原始文本。
 * 预期：`generate` 抛错时先上报真实原因、再原样抛出；这次调用不消耗重试次数。
 */
async function generateText(
  prompt: string,
  generate: GenerateLike,
  model: ModelRefLike | undefined,
  onFailure: ((reason: string) => void) | undefined,
): Promise<string> {
  try {
    const response: unknown = await generate.text(model ? { prompt, model } : { prompt })
    if (
      response === null ||
      response === undefined ||
      typeof response !== "object" ||
      !("text" in response) ||
      typeof (response as { text?: unknown }).text !== "string"
    ) {
      throw new Error("generate.text returned no text")
    }
    return (response as { text: string }).text
  } catch (error) {
    onFailure?.(`generate failed: ${error instanceof Error ? error.message : String(error)}`)
    throw error
  }
}

/** 输入：最终失败原因 + 上报回调；输出：永不返回。预期：先上报再抛，两处收尾一致。 */
function rejectSummary(reason: string, onFailure?: (reason: string) => void): never {
  onFailure?.(reason)
  throw new Error(reason)
}

async function runSummaryPrompt(
  base: string,
  sourceChars: number,
  generate: GenerateLike,
  model: ModelRefLike | undefined,
  maxChars: number | undefined,
  format: SummaryFormat,
  onFailure?: (reason: string) => void,
): Promise<Summary | undefined> {
  let prompt = base
  let reason = "summary rejected"
  for (let attempt = 0; attempt < SUMMARY_ATTEMPTS; attempt += 1) {
    const text = await generateText(prompt, generate, model, onFailure)

    const decoded =
      format === "babel"
        ? toBabelSummary(text)
        : format === "markdown"
          ? decodeMarkdownSummary(text)
          : toSummary(parseJsonSafe(text), "json")
    if (decoded) {
      const result = validateSummary(decoded, sourceChars, MIN_SUMMARY_CHARS, maxChars)
      if (result.ok) return decoded
      reason = result.message
      prompt = `${base}\n\nYour previous reply was rejected: ${result.message}. Return the corrected ${formatName(format)} only.`
      continue
    }
    reason =
      format === "babel"
        ? "reply was not valid Babel with a T/G header"
        : format === "markdown"
          ? "reply was not valid markdown"
          : "reply was not valid JSON matching the shape"
    prompt = `${base}\n\nYour previous reply was not valid ${formatName(format)}. Return the corrected ${formatName(format)} only.`
  }
  return rejectSummary(reason, onFailure)
}

/** 输入：已经拼好的会话内指令；输出：摘要；失败返回 undefined。 */
export async function summarizeInstruction(input: {
  readonly prompt: string
  readonly sourceChars: number
  readonly generate: GenerateLike
  readonly model?: ModelRefLike
  readonly maxChars?: number
  readonly format?: SummaryFormat
  readonly onFailure?: (reason: string) => void
}): Promise<Summary | undefined> {
  return runSummaryPrompt(
    input.prompt,
    input.sourceChars,
    input.generate,
    input.model,
    input.maxChars,
    input.format ?? "json",
    input.onFailure,
  )
}

async function runChoicePrompt(
  base: string,
  candidates: readonly SummaryChoiceCandidate[],
  generate: GenerateLike,
  model: ModelRefLike | undefined,
  maxChars: number | undefined,
  format: SummaryFormat,
  onFailure?: (reason: string) => void,
): Promise<{ readonly summary: Summary; readonly candidate: SummaryChoiceCandidate } | undefined> {
  let prompt = base
  let reason = "choice rejected"
  for (let attempt = 0; attempt < SUMMARY_ATTEMPTS; attempt += 1) {
    const text = await generateText(prompt, generate, model, onFailure)

    const split =
      format === "babel"
        ? splitBabelCandidate(text)
        : format === "markdown"
          ? splitMarkdownCandidate(text)
          : splitCandidate(parseJsonSafe(text))
    const candidateIndex: unknown = split === undefined ? undefined : split.candidate
    // 编号必须是 1..N 的整数；越界或不是数字都算失败，不替模型猜它想合并几个。
    const index =
      typeof candidateIndex === "number" &&
      Number.isInteger(candidateIndex) &&
      candidateIndex >= 1 &&
      candidateIndex <= candidates.length
        ? candidateIndex
        : undefined
    if (split !== undefined && index !== undefined) {
      const candidate = candidates[index - 1]
      if (candidate !== undefined) {
        const decoded = toSummary(split.summary, format)
        if (decoded) {
          const result = validateSummary(
            decoded,
            candidate.sourceChars,
            minSummaryChars(candidate.tier),
            maxChars,
          )
          if (result.ok) return { summary: decoded, candidate }
          reason = result.message
          prompt = `${base}\n\nYour previous reply was rejected: ${result.message}. Return the corrected ${formatName(format)} only.`
          continue
        }
      }
    }
    reason =
      typeof candidateIndex === "number"
        ? `candidate ${candidateIndex.toString()} is outside 1..${candidates.length.toString()}`
        : format === "babel"
          ? "reply was not valid Babel with a valid candidate"
          : format === "markdown"
            ? "reply was not valid markdown with a valid candidate"
            : "reply was not valid JSON with a valid candidate and summary"
    prompt =
      format === "babel"
        ? `${base}\n\nYour previous reply was not valid Babel. Return the corrected Babel only. First line must be \`c=N\` with N from 1 to ${candidates.length.toString()}; second line must be \`T=<title>|G=<goal>\`.`
        : format === "markdown"
          ? `${base}\n\nYour previous reply was not valid markdown. Return the corrected markdown only. First line must be \`candidate: N\` with N from 1 to ${candidates.length.toString()}.`
          : `${base}\n\nYour previous reply was not valid JSON with a valid candidate and summary. Return the corrected JSON only. The top-level "candidate" must be an integer from 1 to ${candidates.length.toString()}; "goal" must be non-empty.`
  }
  return rejectSummary(reason, onFailure)
}

/** 输入：已经拼好的合并指令 + 候选；输出：选择 + 摘要；失败返回 undefined。 */
export async function summarizeChoiceInstruction(input: {
  readonly prompt: string
  readonly candidates: readonly SummaryChoiceCandidate[]
  readonly generate: GenerateLike
  readonly model?: ModelRefLike
  readonly maxChars?: number
  readonly format?: SummaryFormat
  readonly onFailure?: (reason: string) => void
}): Promise<{ readonly summary: Summary; readonly candidate: SummaryChoiceCandidate } | undefined> {
  return runChoicePrompt(
    input.prompt,
    input.candidates,
    input.generate,
    input.model,
    input.maxChars,
    input.format ?? "json",
    input.onFailure,
  )
}
