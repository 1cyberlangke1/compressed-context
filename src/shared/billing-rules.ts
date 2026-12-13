/**
 * 计费守护规则声明：内置声明式规则 + 用户规则文件的校验与合并。
 *
 * 输入：`defineBillingRule` 的规则声明，或用户 `billing-rules.json` 的任意 JSON 值。
 * 输出：冻结的 `BillingRule` 列表（时间窗 / 长上下文悬崖 / 缓存 TTL 三类）。
 * 预期：新增计费规则只声明一次并经 `defineBillingRule` 冻结；
 *       用户文件逐条校验——坏条目丢弃，整份坏掉回退内置规则，绝不抛错；
 *       用户规则与内置同 `id` 时原位替换，其余追加末尾；
 *       本文件只依赖 `node:*` 与 shared 内部模块，可被服务端与 TUI 共同引用。
 */

import { readFile } from "node:fs/promises"
import { join } from "node:path"

import { globalConfigDirectory } from "./config-paths.ts"

/** 用户计费规则文件名；与插件主配置同目录（全局配置目录或其镜像）。 */
export const BILLING_RULES_FILE = "billing-rules.json"

/** 规则种类：决定评估器用哪套字段（时间窗 / 长上下文悬崖 / 缓存 TTL）。 */
export type BillingRuleKind = "time-window" | "context-cliff" | "cache-ttl"

/** 时间窗内的费率标签：低谷价或高峰价。 */
export type BillingWindowLabel = "off-peak" | "peak"

/**
 * 一段 UTC 时间窗（分钟制）。
 * 输入：`startMinuteUtc` / `endMinuteUtc` 为当天 UTC 分钟数（0..1440，左闭右开）。
 * 输出：`BillingTimeWindow`。
 * 预期：`end <= start` 表示跨午夜窗口（例如 16:30–00:30）；`end` 为 1440 等于次日 00:00。
 */
export interface BillingTimeWindow {
  readonly startMinuteUtc: number
  readonly endMinuteUtc: number
  readonly label: BillingWindowLabel
}

/** 时间窗规则：某提供商/模型在一天中的低谷/高峰时段。 */
export interface BillingTimeWindowRule {
  readonly id: string
  readonly kind: "time-window"
  readonly label: string
  readonly provider?: string
  readonly modelPattern?: string
  readonly enabled?: boolean
  readonly windows: readonly BillingTimeWindow[]
}

/** 长上下文悬崖规则：整次请求 token 超过阈值后单价跳档。 */
export interface BillingContextCliffRule {
  readonly id: string
  readonly kind: "context-cliff"
  readonly label: string
  readonly provider?: string
  readonly modelPattern?: string
  readonly enabled?: boolean
  readonly thresholdTokens: number
  /** 接近阈值的判定比例（0..1，缺省 0.9）：达到阈值×该比例起报 approaching。 */
  readonly approachingRatio?: number
}

/** 缓存 TTL 规则：提示缓存的存活秒数与临期提醒线。 */
export interface BillingCacheTtlRule {
  readonly id: string
  readonly kind: "cache-ttl"
  readonly label: string
  readonly provider?: string
  readonly modelPattern?: string
  readonly enabled?: boolean
  readonly ttlSeconds: number
  /** 剩余秒数低于该值起报 expiring（缺省 60）。 */
  readonly expiringSoonSeconds?: number
}

/** 一条计费规则（三类规则的联合）。 */
export type BillingRule = BillingTimeWindowRule | BillingContextCliffRule | BillingCacheTtlRule

/** 模型身份的最小形状（与 `ModelIdentity` 同形，便于调用方直接透传）。 */
export interface BillingModelIdentity {
  readonly providerID?: string
  readonly id?: string
}

/** 输入：任意值；输出：是否是普通对象（非数组、非 null）。 */
function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 输入：任意值；输出：trim 后的非空短字符串，非法返回 undefined。 */
function readShortString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 || trimmed.length > maxLength ? undefined : trimmed
}

/** 输入：任意值 + 闭区间；输出：区间内的整数（含端点），非法返回 undefined。 */
function readIntInRange(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  const rounded = Math.round(value)
  return rounded >= min && rounded <= max ? rounded : undefined
}

/** 输入：任意值 + 闭区间；输出：区间内的有限数（不取整），非法返回 undefined。 */
function readNumberInRange(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : undefined
}

/**
 * 输入：单个时间窗的任意 JSON 值。
 * 输出：合法的 `BillingTimeWindow`，字段不合法时 undefined。
 * 预期：分钟必须为 0..1440 的整数且起止不得相等；标签只接受 off-peak / peak。
 */
function parseTimeWindow(value: unknown): BillingTimeWindow | undefined {
  if (!isRecord(value)) return undefined
  const start = readIntInRange(value["startMinuteUtc"], 0, 1440)
  const end = readIntInRange(value["endMinuteUtc"], 0, 1440)
  const label = value["label"]
  if (start === undefined || end === undefined || start === end) return undefined
  if (label !== "off-peak" && label !== "peak") return undefined
  return { startMinuteUtc: start, endMinuteUtc: end, label }
}

/**
 * 输入：单个规则的任意 JSON 值。
 * 输出：合法的 `BillingRule`（新建对象，字段经校验与收窄），坏条目返回 undefined。
 * 预期：`id` / `label` 必须是非空短字符串；可选字段非法时忽略该字段，
 *       必需字段非法时整条丢弃；`enabled` 只接受真布尔。
 */
export function parseBillingRule(value: unknown): BillingRule | undefined {
  if (!isRecord(value)) return undefined
  const id = readShortString(value["id"], 128)
  const label = readShortString(value["label"], 128)
  if (id === undefined || label === undefined) return undefined
  const kind = value["kind"]
  if (kind !== "time-window" && kind !== "context-cliff" && kind !== "cache-ttl") return undefined
  const provider = readShortString(value["provider"], 128)
  const modelPattern = readShortString(value["modelPattern"], 256)
  const enabled = typeof value["enabled"] === "boolean" ? value["enabled"] : undefined
  const base: {
    readonly id: string
    readonly label: string
    readonly provider?: string
    readonly modelPattern?: string
    readonly enabled?: boolean
  } = {
    id,
    label,
    ...(provider === undefined ? {} : { provider }),
    ...(modelPattern === undefined ? {} : { modelPattern }),
    ...(enabled === undefined ? {} : { enabled }),
  }
  if (kind === "time-window") {
    const rawWindows = value["windows"]
    if (!Array.isArray(rawWindows)) return undefined
    const windows = rawWindows.flatMap((item) => {
      const parsed = parseTimeWindow(item)
      return parsed === undefined ? [] : [parsed]
    })
    if (windows.length === 0) return undefined
    return { ...base, kind, windows }
  }
  if (kind === "context-cliff") {
    const threshold = readIntInRange(value["thresholdTokens"], 1_000, 100_000_000)
    if (threshold === undefined) return undefined
    const ratio = readNumberInRange(value["approachingRatio"], 0.01, 0.99)
    return { ...base, kind, thresholdTokens: threshold, ...(ratio === undefined ? {} : { approachingRatio: ratio }) }
  }
  const ttl = readIntInRange(value["ttlSeconds"], 1, 604_800)
  if (ttl === undefined) return undefined
  const soon = readIntInRange(value["expiringSoonSeconds"], 1, ttl)
  return { ...base, kind, ttlSeconds: ttl, ...(soon === undefined ? {} : { expiringSoonSeconds: soon }) }
}

/**
 * 输入：一条已声明规则（TS 调用方传入的完整形）。
 * 输出：经同一套校验收窄后的冻结规则（`windows` 数组与每个窗口一并冻结）。
 * 预期：声明期就拦住非法规则（抛错），与 `defineFeature` 空名拦截同一策略；
 *       返回新对象，事后改入参不会影响已冻结规则。
 */
export function defineBillingRule(definition: BillingRule): BillingRule {
  const parsed = parseBillingRule(definition)
  if (parsed === undefined) throw new Error(`invalid billing rule: ${definition.id}`)
  if (parsed.kind === "time-window") {
    return Object.freeze({
      ...parsed,
      windows: Object.freeze(parsed.windows.map((window) => Object.freeze({ ...window }))),
    })
  }
  return Object.freeze({ ...parsed })
}

/**
 * 输入：任意 JSON 值（数组，或 `{ rules: [...] }` 对象）。
 * 输出：逐条校验后的规则列表；非数组/非该形状时为空列表。
 * 预期：坏条目逐条丢弃不影响好条目；绝不抛错。
 */
export function parseBillingRules(value: unknown): readonly BillingRule[] {
  const items = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value["rules"]) ? value["rules"] : []
  const rules: BillingRule[] = []
  for (const item of items) {
    const parsed = parseBillingRule(item)
    if (parsed !== undefined) rules.push(parsed)
  }
  return rules
}

/**
 * 输入：JSON 文本（可能为空/缺失/坏掉）。
 * 输出：逐条校验后的用户规则列表。
 * 预期：解析失败、非数组顶层都回退空列表，由调用方与内置规则合并。
 */
export function parseBillingRulesJson(text: string | undefined): readonly BillingRule[] {
  if (text === undefined || text.trim().length === 0) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    return []
  }
  return parseBillingRules(parsed)
}

/**
 * 输入：基线规则 + 用户规则。
 * 输出：合并后的规则列表（基线顺序保持）。
 * 预期：用户规则与基线同 `id` 时原位替换（改价/关停都走这条），其余按出现顺序追加末尾；
 *       用户列表内部同 `id` 重复时以最后一条为准、位置取首次出现处。
 */
export function mergeBillingRules(
  base: readonly BillingRule[],
  user: readonly BillingRule[],
): readonly BillingRule[] {
  const byId = new Map<string, BillingRule>()
  for (const rule of base) byId.set(rule.id, rule)
  for (const rule of user) byId.set(rule.id, rule)
  return [...byId.values()]
}

/**
 * 输入：计费规则 + 模型身份（可为空）。
 * 输出：该规则是否命中当前模型。
 * 预期：`enabled: false` 永不命中；`provider` 按大小写不敏感精确匹配；
 *       `modelPattern` 是仅含 `*` 通配的 glob，同时对模型名与 `provider/model` 全名尝试；
 *       两者都没声明时命中全部模型；模型缺失而规则有限定条件时不命中。
 */
export function billingRuleMatches(rule: BillingRule, model: BillingModelIdentity | undefined): boolean {
  if (rule.enabled === false) return false
  if (rule.provider !== undefined) {
    if (model?.providerID === undefined) return false
    if (model.providerID.toLowerCase() !== rule.provider.toLowerCase()) return false
  }
  if (rule.modelPattern !== undefined) {
    if (model?.id === undefined) return false
    const source = rule.modelPattern
      .split("*")
      .map((part) => part.replaceAll(/[.*+?^${}()|[\]\\]/g, (char) => `\\${char}`))
      .join(".*")
    const pattern = new RegExp(`^${source}$`, "i")
    const fullName = model.providerID === undefined ? model.id : `${model.providerID}/${model.id}`
    if (!pattern.test(model.id) && !pattern.test(fullName)) return false
  }
  return true
}

/** 内置计费守卫规则：DeepSeek 低谷时段、主流模型长上下文悬崖、提示缓存 TTL。 */
export const BUILTIN_BILLING_RULES: readonly BillingRule[] = [
  // DeepSeek 低谷时段 00:30–08:30（北京时间，UTC+8）= 16:30–00:30 UTC，跨午夜窗口。
  defineBillingRule({
    id: "deepseek-off-peak",
    kind: "time-window",
    label: "DeepSeek",
    provider: "deepseek",
    windows: [{ startMinuteUtc: 16 * 60 + 30, endMinuteUtc: 30, label: "off-peak" }],
  }),
  defineBillingRule({
    id: "claude-long-context",
    kind: "context-cliff",
    label: "Claude",
    modelPattern: "claude*",
    thresholdTokens: 200_000,
  }),
  defineBillingRule({
    id: "gemini-long-context",
    kind: "context-cliff",
    label: "Gemini",
    modelPattern: "gemini*",
    thresholdTokens: 200_000,
  }),
  defineBillingRule({
    id: "gpt-long-context",
    kind: "context-cliff",
    label: "GPT",
    modelPattern: "gpt-*",
    thresholdTokens: 128_000,
  }),
  defineBillingRule({
    id: "anthropic-cache-ttl",
    kind: "cache-ttl",
    label: "Anthropic",
    provider: "anthropic",
    ttlSeconds: 300,
    expiringSoonSeconds: 60,
  }),
  defineBillingRule({
    id: "openai-cache-ttl",
    kind: "cache-ttl",
    label: "OpenAI",
    provider: "openai",
    ttlSeconds: 300,
    expiringSoonSeconds: 60,
  }),
]

/** 输入：配置目录；输出：该目录下的用户计费规则文件绝对路径。 */
export function billingRulesPath(directory: string): string {
  return join(directory, BILLING_RULES_FILE)
}

/**
 * 输入：配置目录（缺省为全局配置目录）。
 * 输出：内置规则与用户规则文件合并后的规则列表。
 * 预期：文件缺失/读失败/解析失败一律回退纯内置规则，绝不抛错；
 *       只读一次目标文件，不扫描其他目录。
 */
export async function loadBillingRules(directory?: string): Promise<readonly BillingRule[]> {
  const dir = directory ?? globalConfigDirectory()
  let text: string | undefined
  try {
    text = await readFile(billingRulesPath(dir), "utf8")
  } catch {
    return BUILTIN_BILLING_RULES
  }
  return mergeBillingRules(BUILTIN_BILLING_RULES, parseBillingRulesJson(text))
}
