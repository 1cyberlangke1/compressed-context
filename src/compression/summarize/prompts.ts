import type { SummaryFormat, SummaryLanguage } from "../../shared/settings.ts"
import type { Tier } from "../state.ts"
import { shapeLines } from "../shape.ts"
import { MAX_SUMMARY_CHARS } from "../validate.ts"
import type { MergeBlockSummary, SummaryPromptOptions } from "./types.ts"

/** 输入：摘要语言；输出：只用于提示词的语言约束。 */
function languageLine(language: SummaryLanguage | undefined): string {
  if (language === "zh") return "Write the summary in Chinese."
  if (language === "en") return "Write the summary in English."
  return "Write in the source conversation's primary language."
}

/** 输入：选项；输出：长度、语言和格式规则提示行。 */
function promptRules(options: SummaryPromptOptions | undefined): string[] {
  const maxChars = options?.maxChars ?? MAX_SUMMARY_CHARS
  const lines =
    options?.format === "babel"
      ? [
          "- Omnilingual & Symbolic Collapse: freely traverse all languages (e.g. Chinese concepts, English identifiers, German compounds, Japanese kanji, Latin roots), Emoji (e.g. ✅, ❌, ⚠️, ⏳, 🎯, 📦, ♻), and math/logic symbols (e.g. =>, ¬, &, |, ->, ?=>, ∈), picking the single highest-density token for each meaning.",
          "- Strict Structural Mapping (BT-P8): all body statements MUST use high-density anchors; natural language sentences and markdown headings are strictly forbidden:",
          "  * Modules: `S[module]`, define abbrev once via `@[short=full]`.",
          "  * Decisions: `D[decision]:cause=>effect` (strictly no prose clauses; use ¬bad & good).",
          "  * Open objectives: `⏳[target]: <goal> (?=> <next>)`, carry forward verbatim across tiers until completed (✅) or superseded.",
          "  * Files `F:[...]` complete, never \"various files\"; copy full paths with line numbers (F[path:line]).",
          "  * commands `C:[...]` verbatim, never paraphrase.",
          "  * Parameters: `Config[target]:k=v(unit)`, exact values, no rounding, never estimate.",
          "  * Logic: pipelines `A>B>C`, causality `A=>B`, conditions `?cond=>action`.",
          "  * Exceptions: `!object:pitfall` (compact error/failure signature, no narrative).",
          "  * Evaluations: `Eval[A/B]:result`.",
          "  * Parallel items flattened: `[A, B, C]`.",
          "- Notation only, not content: lossless entity graph, exact numbers (no rounding), versions, config keys, thresholds, formulas, conditions, causality, exceptions, comparisons, placeholders, paths, signatures, error text; unknown=?/NULL, never invent.",
          "- Pruning: mark obsolete approaches with single inline marker `[SUPERSEDED by #bN]` and purge historical details.",
          "- Anti-pattern: strictly forbid writing Chinese/English clauses inside brackets (BAD: `D[x]:为了避免A并防止B` -> GOOD: `D[x]:¬A & ¬B`).",
        ]
      : options?.format === "markdown"
        ? [
            "- Return ONLY markdown, no JSON, no code fences.",
            "- Start with a short `# Title` line.",
            "- Only include sections with real content; never invent entries to fill a section.",
            "- Use real file paths in `## Files`; put config keys and function names in `## Facts`.",
            "- Put work in `### Completed` only when it was actually finished; plans go in `### Active` or `## Open Items`.",
            "- Keep still-open user objectives and planned next steps in `### Active` or `## Open Items` (e.g. `- Open objective: <goal>`); carry them forward across merges.",
            `- Keep this summary under ${maxChars.toString()} characters.`,
          ]
        : [
            "- Only \"goal\" is required. Omit any optional field that has no real content; never invent entries to fill it.",
            "- Use \"files\" only for real file paths; put config keys and function names in \"facts\".",
            "- Put work in \"progress.completed\" only when the source shows it was finished; plans go in \"progress.active\" or \"open_items\".",
            "- Carry forward still-open user objectives in \"open_items\"; re-carry them across merges.",
            `- Keep this summary under ${maxChars.toString()} characters.`,
          ]
  if (options?.totalChars !== undefined) {
    lines.push(`- The whole active checkpoint chain must stay under ${options.totalChars.toString()} characters.`)
  }
  // Babel 的卖点就是跨语言/符号密度，不能再强制单一语言。
  if (options?.format !== "babel") lines.push(`- ${languageLine(options?.language)}`)
  return lines
}

/** 输入：摘要格式；输出：提示词和错误里的格式名。 */
export function formatName(format: SummaryFormat): string {
  if (format === "babel") return "Babel"
  if (format === "markdown") return "Markdown"
  return "JSON"
}

const BABEL_T1_RULES = `Guidance (BT-P8 Dense Symbolic Babel):
- Target: peer LLM. Self-contained history, not current instructions. Pure Babel notation only, zero prose.
- The summary records the PAST as of this block. Outcomes are settled facts (✅), not active directives to re-run.
- Lossless coverage: keep objective, constraints, decisions with logical causality (D[decision]:cause=>effect), shipped outcomes (✅), open items/objectives (⏳[target]: <goal> (?=> <next>)), and failure lessons (!object:pitfall).
- Open objectives carry-forward: active user objectives (⏳) must be recorded; in later merges they carry forward verbatim until completed (✅) or superseded.
- Exact technical facts: full paths with line numbers (F[path:line]), logic code lines, signatures, errors, versions, config keys, thresholds, measured values (Config[target]:k=v).
- Abbrev: define once @[short=long], reuse the short form; never write the same long name twice.
- Omit build/test logs, repeated reads, exploration that produced nothing, abandoned attempts (!attempt:err=>drop), and settled discussion.
- Anti-pattern: strictly forbid writing Chinese/English clauses inside brackets (BAD: D[x]:为了... -> GOOD: D[x]:¬A & B).`

const BABEL_T2_RULES = `Guidance for merging existing checkpoints:
- The sources are already compressed Babel blocks; merge them into one compact Babel block without re-telling. Pure Babel notation only. Leverage Emoji and logic symbols for compact deduplication.
- Deduplicate & consolidate: merge identical S[module] across blocks into one latest module. Flatten parallel items: S[mod]:[feat1, feat2], F:[path1, path2].
- State evolution: merge Config[target] into latest final parameters; update D[decision]:cause=>effect to current consensus.
- Prune superseded items: mark obsolete decisions/approaches with single inline marker [SUPERSEDED by #bN] and purge their historical details.
- Preserve open trajectory: re-carry open ⏳[target] verbatim from source blocks — they survive across tiers until completed (✅) or superseded. Keep unresolved !object:pitfall issues and user expectations.
- Drop process, full diffs, non-load-bearing line numbers, and settled exploration.
- Target roughly 50-150 tokens per source block. Pure symbolic density.`

const BABEL_T3_RULES = `Guidance for ultra-condensing existing checkpoints:
- Reduce the sources to an ultra-minimal telegraphic lookup index. Pure symbols, Emoji, and dense keywords only.
- Index rows: 1-2 dense anchor lines per source component: S[module]:final_outcome | Config[key]=value.
- Invariants only: keep only shipped architectural invariants, active constraints, and uncompleted user goals (⏳).
- Purge: drop all intermediate D[decision] rationale, resolved !errors, and obsolete history.
- Open user-requested objectives (⏳) survive until a later source marks them completed (✅) or superseded.
- Target roughly 30-60 tokens per source block. Absolute token floor.`

const TIER1_RULES = `Guidance:
- This checkpoint replaces the messages above; the next reader sees it instead of them, so it must stand on its own.
- The summary records the PAST as of this block's creation. Describe what already happened as settled history, never as live directives to re-execute.
- Copy exact identifiers instead of describing them: full paths with line numbers, function and type signatures, the line of code that carries the logic, error text, versions, config keys, thresholds, and measured numbers.
- For each decision, say why it was made. Keep discovered constraints, the user's objective and any change of direction, the reason behind important actions, unanswered questions, and work the user still expects.
- Open objectives carry-forward: if the conversation contains an active user objective or planned next step that is neither completed nor superseded, keep an explicit line (e.g. "- Open objective: <goal>").
- Quote the user only when the exact wording matters; otherwise paraphrase and never invent a quote.
- Omit build/test logs, repeated reads, exploration that produced nothing, abandoned attempts (keep one line on why they failed), repeated status checks, and discussion that has already reached a conclusion.
- If space is tight, keep in this order: objective and constraints; decisions and reasons; exact technical facts; conclusions; lessons from failures.
- Prefer short factual entries over prose. Group related entries under the field that fits them.`

const TIER2_RULES = `Guidance for merging existing checkpoints:
- The sources are already compressed summaries, not raw conversation. Merge them into one checkpoint that covers all of them; do not re-tell the process.
- Keep only what future work needs: the latest objective and hard constraints; decisions with their reasons; final outcomes; open items and blocked work; the user's still-open expectations.
- Open objectives: if ANY source block's summary names an open user objective that is not marked completed or superseded, re-carry it verbatim (e.g. "- Open objective: <goal>"). They are the last thing to drop and the first thing to restore.
- Keep exact paths, signatures, errors, versions, config keys, and measured values only when they still matter. Drop line numbers, full diffs, code listings, logs, repeated reads, and intermediate debugging.
- Merge duplicate facts across sources and keep the latest status. Whether content is OBSOLETE or SUPERSEDED — mark with a single line: '[SUPERSEDED by #bN]' or '[OBSOLETE: <reason>]'. Do NOT keep obsolete details.
- A failed attempt may stay as one line saying what failed and why, because that prevents repeating it.
- Target roughly 50-150 tokens per source block. Prefer dense factual entries over narrative.`

const TIER3_RULES = `Guidance for ultra-condensing existing checkpoints:
- Reduce the sources to a lookup index. Keep only shipped outcomes, open work, architectural decisions, and critical constraints.
- For each source block, keep one to three single-line facts: subject plus outcome.
- Drop explanations, rationale details, process, logs, and anything already marked obsolete or superseded.
- Open user-requested objectives survive until a later source marks them completed or superseded.
- Target roughly 30-60 tokens per source block.`

function rulesFor(tier: Tier, format?: SummaryFormat): string {
  // T4+ 复用 T3 的 ultra-condensed 规则：合并动作与深度无关，只有候选密度不同。
  if (format === "babel") return tier === 1 ? BABEL_T1_RULES : tier === 2 ? BABEL_T2_RULES : BABEL_T3_RULES
  if (tier === 2) return TIER2_RULES
  if (tier >= 3) return TIER3_RULES
  return TIER1_RULES
}

/** T1 的会话内指令：历史已经在 session 前缀里，只追加这段。 */
export function buildT1Instruction(options?: SummaryPromptOptions): string {
  return [
    "You are writing a checkpoint for the older part of the conversation above.",
    "Summarize only the messages before the final user message; ignore the final user message and anything after it.",
    "The checkpoint replaces those older messages; make it self-contained.",
    "",
    ...shapeLines(options?.format, false),
    "",
    rulesFor(1, options?.format),
    ...promptRules(options),
  ].join("\n")
}

/** T2/T3 的会话内指令：checkpoint 已经在 session 前缀里，只追加块组和规则。 */
export function buildMergeInstruction(input: {
  /** 合并后的目标层，决定用哪套长度规则。 */
  readonly targetTier: Tier
  /** 待合并的块组（从老到新）；模型从这个组里取前缀。 */
  readonly blocks: readonly MergeBlockSummary[]
  readonly options?: SummaryPromptOptions
}): string {
  const lines = input.blocks.map((block, index) => {
    const title = block.title === "" ? "" : ` "${block.title}"`
    const goal = block.goal === "" ? "" : ` — ${block.goal}`
    return `${(index + 1).toString()}. #${block.id} T${block.tier.toString()}${title}${goal}`
  })
  const rules =
    input.options?.format === "babel"
      ? BABEL_CHOICE_RULES
      : input.options?.format === "markdown"
        ? MARKDOWN_CHOICE_RULES
        : CHOICE_RULES
  return [
    "The checkpoint at the top of the conversation contains summary blocks.",
    "Merge a PREFIX of the block group below into ONE checkpoint; every block outside the group is context only.",
    "The messages after the checkpoint describe the current task; use them only to judge what is least needed, never include them in the merged summary.",
    `Decide how many blocks to merge: from 1 to ${input.blocks.length.toString()}. 1 means re-condense that single block one tier higher.`,
    `The merged block becomes tier ${input.targetTier.toString()}.`,
    "",
    ...shapeLines(input.options?.format, true),
    "",
    rules,
    ...promptRules(input.options),
    "",
    "Block group (oldest first):",
    ...lines,
  ].join("\n")
}

const CHOICE_RULES = `Guidance for choosing and merging:
- Merge the FIRST N blocks of the group below into ONE checkpoint. Blocks after the Nth stay untouched; blocks outside the group are context only.
- Add a top-level "candidate": N field to the JSON object, where N is how many blocks you merge (1..group size). The rest of the object must follow the exact shape above.
- N = 1 means re-condensing that single block one tier higher: keep noticeably more detail per source block than a multi-block merge.
- Keep the latest objective and hard constraints, decisions with their reasons, final outcomes, open items and blocked work, and exact facts that still matter.
- Open objectives: re-carry open user objectives verbatim from source blocks until marked completed or superseded.
- Merge duplicate facts across the merged blocks, keep the latest status, and mark superseded or obsolete content with '[SUPERSEDED by #bN]' without keeping its details.
- Drop process, logs, repeated reads, full diffs, and non-load-bearing line numbers.
- If the output tier is 2, target roughly 50-150 tokens per source block. If the output tier is 3, be ultra-condensed: one to three single-line facts per source block.
- Do not invent facts. Write in the source conversation's primary language.`

const MARKDOWN_CHOICE_RULES = `Guidance for choosing and merging:
- Merge the FIRST N blocks of the group below into ONE checkpoint. Blocks after the Nth stay untouched; blocks outside the group are context only.
- First line must be \`candidate: N\`, where N is how many blocks you merge (1..group size).
- N = 1 means re-condensing that single block one tier higher: keep noticeably more detail per source block than a multi-block merge.
- After that line, write a self-contained markdown checkpoint starting with a short \`# Title\`.
- Keep the latest objective and hard constraints, decisions with their reasons, final outcomes, open items and blocked work, and exact facts that still matter.
- Open objectives: re-carry open user objectives verbatim from source blocks until marked completed or superseded (e.g. "- Open objective: ...").
- Merge duplicate facts across the merged blocks, keep the latest status, and mark superseded or obsolete content with '[SUPERSEDED by #bN]' without keeping its details.
- Drop process, logs, repeated reads, full diffs, and non-load-bearing line numbers.
- If the output tier is 2, target roughly 50-150 tokens per source block. If the output tier is 3, be ultra-condensed: one to three single-line facts per source block.
- Do not invent facts. Write in the source conversation's primary language.`

const BABEL_CHOICE_RULES = `Guidance for choosing and merging:
- Merge the FIRST N blocks of the group below into ONE checkpoint. Blocks after the Nth stay untouched; blocks outside the group are context only.
- First line must be \`c=N\`, where N is how many blocks you merge (1..group size). Second line must be \`T=<short title>|G=<one-line goal>\`; after that output strictly in dense Babel notation using single-character anchors (S[], D[], Config[], F[], ?=>, !:, Eval[]) and Emoji/logic symbols. Zero prose, zero sentences, zero markdown headings.
- N = 1 means re-condensing that single block one tier higher: keep noticeably more detail per source block than a multi-block merge.
- Babel changes only notation, not content: same policy as a normal merge checkpoint. No Markdown headings, no JSON, no prose/sentences, no code fences. Use Emoji and math/logic symbols for symbolic collapse.
- Keep the latest objective and hard constraints, decisions with logical causality (D[x]:A=>B), final outcomes, open items, blocked work, and exact facts that still matter.
- Open objectives: re-carry open ⏳[target] verbatim from source blocks until marked completed (✅) or superseded.
- Merge duplicate facts across the merged blocks, keep the latest status, and mark superseded approaches with [SUPERSEDED by #bN] without keeping historical details.
- Drop process, logs, repeated reads, full diffs, and non-load-bearing line numbers.
- If the output tier is 2, target roughly 50-150 tokens per source block. If the output tier is 3, be ultra-condensed: one to three single-line facts per source block.
- Do not invent facts.`
