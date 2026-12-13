/**
 * 计费守护纯评估器：时间窗倒计时 / 长上下文悬崖 / 缓存 TTL / 缓存丢失警告。
 *
 * 输入：当前时刻、模型身份、整次请求 token 估算（四层绝不低估口径由调用方算好传入）、
 *       缓存锚点、上一模型与前缀是否变化、规则列表（缺省内置规则）。
 * 输出：结构化评估状态（时间窗状态、最近悬崖、最近缓存 TTL、统一警告列表）与
 *       响应式布局决议（侧栏/页脚 + 降级档位）。
 * 预期：纯函数、无 IO、无语言文案；非法数字一律夹紧为安全值；
 *       token 估算只接受「绝不低估」的上界口径（锚定真实前缀 + UCB 增量 +
 *       非对称上包络 + UTF-8 字节硬顶），悬崖判定宁可早报警不可漏报警；
 *       缓存 TTL 按锚点创建时间逐条算到期时刻，锚点自带 TTL 时优先于规则；
 *       本文件零运行时依赖，可被服务端与 TUI 共同引用。
 */

import {
  BUILTIN_BILLING_RULES,
  billingRuleMatches,
  type BillingCacheTtlRule,
  type BillingModelIdentity,
  type BillingRule,
  type BillingTimeWindow,
  type BillingWindowLabel,
} from "./billing-rules.ts"

export type { BillingModelIdentity }

/** 悬崖状态：未接近 / 临近阈值 / 已跨过阈值。 */
export type BillingCliffStatus = "ok" | "approaching" | "crossed"

/** 缓存 TTL 状态：充裕 / 临期 / 已过期。 */
export type BillingCacheStatus = "ok" | "expiring" | "expired"

/** 缓存丢失的成因：切换了模型，或前缀被改写（二选一，模型切换优先）。 */
export type BillingCacheLossCause = "model-switch" | "prefix-change"

/** 统一警告种类；按严重度排序后供紧凑状态条只展示最糟的一条。 */
export type BillingWarningKind =
  | "cache-expired"
  | "cliff-crossed"
  | "model-switch"
  | "prefix-change"
  | "cache-expiring"
  | "cliff-approaching"

/** 一条统一警告：种类 + 关联规则 + 关键数字（其余字段按种类取舍）。 */
export interface BillingWarning {
  readonly kind: BillingWarningKind
  readonly ruleId?: string
  readonly label?: string
  readonly thresholdTokens?: number
  readonly estimatedTokens?: number
  readonly remainingSeconds?: number
}

/**
 * 一次提示缓存写入的锚点。
 * 输入：`at` 为写入时刻（ms epoch）；`ttlSeconds` 为该次写入实际的 TTL（秒），
 *       缺省时由命中的 cache-ttl 规则给出。
 * 预期：评估器按 `at + ttlSeconds` 算到期时刻，不猜测写入时刻。
 */
export interface BillingCacheAnchor {
  readonly at: number
  readonly ttlSeconds?: number
}

/** 时间窗评估结果：当前是否在窗内、哪个标签、下一次切换的时刻与倒计时秒数。 */
export interface BillingTimeState {
  readonly ruleId: string
  readonly label: string
  readonly inWindow: boolean
  readonly windowLabel: BillingWindowLabel | undefined
  readonly nextTransitionAt: number | undefined
  readonly secondsToNextTransition: number | undefined
}

/** 长上下文悬崖评估结果：阈值、估算、剩余（可为负 = 已超）与比例。 */
export interface BillingCliffState {
  readonly ruleId: string
  readonly label: string
  readonly thresholdTokens: number
  readonly estimatedTokens: number
  readonly remainingTokens: number
  readonly ratio: number
  readonly status: BillingCliffStatus
}

/** 缓存 TTL 评估结果：锚点、到期时刻、剩余秒数（可为负 = 已过期）与状态。 */
export interface BillingCacheState {
  readonly ruleId: string | undefined
  readonly anchorAt: number
  readonly expiresAt: number
  readonly ttlSeconds: number
  readonly remainingSeconds: number
  readonly status: BillingCacheStatus
}

/** 一次完整评估：各维度明细 + 最近的一项 + 统一警告列表（按严重度排序）。 */
export interface BillingGuardState {
  readonly timeWindows: readonly BillingTimeState[]
  readonly cliffs: readonly BillingCliffState[]
  readonly nearestCliff: BillingCliffState | undefined
  readonly caches: readonly BillingCacheState[]
  readonly nearestCache: BillingCacheState | undefined
  readonly cacheLoss: BillingCacheLossCause | undefined
  readonly warnings: readonly BillingWarning[]
}

/** 评估入参；`estimatedTokens` 必须是调用方算好的绝不低估上界（见文件头）。 */
export interface BillingGuardInput {
  readonly now: number
  readonly model?: BillingModelIdentity | undefined
  readonly estimatedTokens?: number | undefined
  readonly cacheAnchors?: readonly BillingCacheAnchor[] | undefined
  readonly previousModel?: BillingModelIdentity | undefined
  readonly prefixChanged?: boolean | undefined
  readonly rules?: readonly BillingRule[] | undefined
}

/** 缺省的临近比例与临期秒数（规则未声明时的口径）。 */
const DEFAULT_APPROACHING_RATIO = 0.9
const DEFAULT_EXPIRING_SOON_SECONDS = 60
const DEFAULT_CACHE_TTL_SECONDS = 300
const MINUTES_PER_DAY = 1440

/** 输入：任意数字；输出：非负有限数（非法时 0）。 */
function nonNegative(value: number | undefined): number {
  return value === undefined || !Number.isFinite(value) || value < 0 ? 0 : value
}

/** 输入：时刻 ms + 当天分钟；输出：该分钟当天 UTC 00:00 起算的 epoch ms（含次日进位）。 */
function dayMinuteEpoch(now: number, minuteOfDay: number): number {
  const date = new Date(now)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) + minuteOfDay * 60_000
}

/**
 * 输入：时刻 ms + 一个时间窗。
 * 输出：该窗是否包含此刻。
 * 预期：左闭右开；`end <= start` 的跨午夜窗口在午夜两侧都算窗内；
 *       `end` 为 1440 时右界即次日 00:00（用分钟数比较天然成立）。
 */
export function isInBillingWindow(now: number, window: BillingTimeWindow): boolean {
  const date = new Date(now)
  const minute = date.getUTCHours() * 60 + date.getUTCMinutes()
  const { startMinuteUtc, endMinuteUtc } = window
  if (startMinuteUtc < endMinuteUtc) return minute >= startMinuteUtc && minute < endMinuteUtc
  return minute >= startMinuteUtc || minute < endMinuteUtc
}

/**
 * 输入：时刻 ms + 时间窗列表。
 * 输出：下一次窗界切换的 epoch ms（严格大于 `now`）；列表为空时 undefined。
 * 预期：枚举当天与前后两天的每个窗界时刻取最小未来值，跨午夜窗同样正确。
 */
function nextTransitionAt(now: number, windows: readonly BillingTimeWindow[]): number | undefined {
  if (windows.length === 0) return undefined
  let best: number | undefined
  for (const window of windows) {
    for (const minute of [window.startMinuteUtc, window.endMinuteUtc]) {
      for (const dayOffset of [-1, 0, 1, 2]) {
        const candidate = dayMinuteEpoch(now, minute) + dayOffset * MINUTES_PER_DAY * 60_000
        if (candidate > now && (best === undefined || candidate < best)) best = candidate
      }
    }
  }
  return best
}

/** 输入：秒数；输出：`45s` / `12m` / `2h05m` 紧凑时长文本。预期：负数与非法按 0 秒显示 `0s`。 */
export function formatBillingDuration(totalSeconds: number): string {
  const seconds = Math.floor(nonNegative(totalSeconds))
  if (seconds < 60) return `${seconds.toString()}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60).toString()}m`
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  return `${hours.toString()}h${minutes.toString().padStart(2, "0")}m`
}

/** 输入：秒数；输出：`mm:ss` 时钟文本（小时并入分钟位）。预期：负数与非法按 `00:00` 显示。 */
export function formatBillingClock(totalSeconds: number): string {
  const seconds = Math.floor(nonNegative(totalSeconds))
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return `${minutes.toString().padStart(2, "0")}:${rest.toString().padStart(2, "0")}`
}

/** 统一奖励的严重度序：缓存过期 > 悬崖已跨 > 缓存丢失 > 缓存临期 > 悬崖临近。 */
const WARNING_PRIORITY: Readonly<Record<BillingWarningKind, number>> = {
  "cache-expired": 0,
  "cliff-crossed": 1,
  "model-switch": 2,
  "prefix-change": 2,
  "cache-expiring": 3,
  "cliff-approaching": 4,
}

/**
 * 输入：评估入参。
 * 输出：完整评估状态（见 `BillingGuardState`）。
 * 预期：只评估命中当前模型且未被关停的规则；时间窗逐条报当前标签与下一次切换；
 *       悬崖按调用方传入的绝不低估估算判 approaching/crossed，
 *       `nearestCliff` 取已跨过的最大阈值优先、其次剩余最小者；
 *       缓存逐锚点算到期（锚点 TTL 优先于规则 TTL，规则缺省 300s）并按到期升序，
 *       `nearestCache` 取最先到期者；
 *       模型切换（与上一模型不一致）优先于前缀变化报 cacheLoss；
 *       `warnings` 按严重度排序，同级保持评估顺序。
 */
export function evaluateBillingGuard(input: BillingGuardInput): BillingGuardState {
  const now = Number.isFinite(input.now) ? input.now : 0
  const model = input.model
  const rules = input.rules ?? BUILTIN_BILLING_RULES
  const estimated = Math.floor(nonNegative(input.estimatedTokens))

  const timeWindows: BillingTimeState[] = []
  const cliffs: BillingCliffState[] = []
  const ttlRules = rules.filter(
    (rule): rule is BillingCacheTtlRule => rule.kind === "cache-ttl" && billingRuleMatches(rule, model),
  )

  for (const rule of rules) {
    if (rule.kind === "time-window" && billingRuleMatches(rule, model)) {
      const activeWindow = rule.windows.find((window) => isInBillingWindow(now, window))
      const transition = nextTransitionAt(now, rule.windows)
      timeWindows.push({
        ruleId: rule.id,
        label: rule.label,
        inWindow: activeWindow !== undefined,
        windowLabel: activeWindow?.label,
        nextTransitionAt: transition,
        secondsToNextTransition:
          transition === undefined ? undefined : Math.max(0, Math.floor((transition - now) / 1000)),
      })
    } else if (rule.kind === "context-cliff" && billingRuleMatches(rule, model)) {
      const ratio = rule.thresholdTokens > 0 ? estimated / rule.thresholdTokens : 0
      const approachingRatio = rule.approachingRatio ?? DEFAULT_APPROACHING_RATIO
      cliffs.push({
        ruleId: rule.id,
        label: rule.label,
        thresholdTokens: rule.thresholdTokens,
        estimatedTokens: estimated,
        remainingTokens: rule.thresholdTokens - estimated,
        ratio,
        status: ratio >= 1 ? "crossed" : ratio >= approachingRatio ? "approaching" : "ok",
      })
    }
  }

  const caches: BillingCacheState[] = (input.cacheAnchors ?? []).flatMap((anchor) => {
    if (!Number.isFinite(anchor.at)) return []
    const rule = ttlRules[0]
    const anchorTtl =
      anchor.ttlSeconds !== undefined && Number.isFinite(anchor.ttlSeconds) && anchor.ttlSeconds > 0
        ? anchor.ttlSeconds
        : undefined
    const ttlSeconds = anchorTtl ?? rule?.ttlSeconds ?? DEFAULT_CACHE_TTL_SECONDS
    const expiresAt = anchor.at + ttlSeconds * 1000
    const remainingSeconds = Math.floor((expiresAt - now) / 1000)
    const soonSeconds = rule?.expiringSoonSeconds ?? DEFAULT_EXPIRING_SOON_SECONDS
    return [
      {
        ruleId: rule?.id,
        anchorAt: anchor.at,
        expiresAt,
        ttlSeconds,
        remainingSeconds,
        status: remainingSeconds <= 0 ? "expired" : remainingSeconds <= soonSeconds ? "expiring" : ("ok" as const),
      },
    ]
  })
  caches.sort((left, right) => left.expiresAt - right.expiresAt)

  const previous = input.previousModel
  const modelSwitched =
    previous !== undefined &&
    model !== undefined &&
    (previous.id !== model.id || previous.providerID !== model.providerID)
  const cacheLoss: BillingCacheLossCause | undefined = modelSwitched
    ? "model-switch"
    : input.prefixChanged === true
      ? "prefix-change"
      : undefined

  const crossed = cliffs.filter((cliff) => cliff.status === "crossed")
  const nearestCliff =
    crossed.length > 0
      ? crossed.reduce((best, cliff) => (cliff.thresholdTokens > best.thresholdTokens ? cliff : best))
      : cliffs.reduce<BillingCliffState | undefined>(
          (best, cliff) => (best === undefined || cliff.remainingTokens < best.remainingTokens ? cliff : best),
          undefined,
        )

  const warnings: BillingWarning[] = []
  for (const cliff of cliffs) {
    if (cliff.status === "crossed") {
      warnings.push({
        kind: "cliff-crossed",
        ruleId: cliff.ruleId,
        label: cliff.label,
        thresholdTokens: cliff.thresholdTokens,
        estimatedTokens: cliff.estimatedTokens,
      })
    } else if (cliff.status === "approaching") {
      warnings.push({
        kind: "cliff-approaching",
        ruleId: cliff.ruleId,
        label: cliff.label,
        thresholdTokens: cliff.thresholdTokens,
        estimatedTokens: cliff.estimatedTokens,
      })
    }
  }
  if (cacheLoss !== undefined) warnings.push({ kind: cacheLoss })
  for (const cache of caches) {
    if (cache.status === "expired") {
      warnings.push({
        kind: "cache-expired",
        ...(cache.ruleId === undefined ? {} : { ruleId: cache.ruleId }),
        remainingSeconds: cache.remainingSeconds,
      })
    } else if (cache.status === "expiring") {
      warnings.push({
        kind: "cache-expiring",
        ...(cache.ruleId === undefined ? {} : { ruleId: cache.ruleId }),
        remainingSeconds: cache.remainingSeconds,
      })
    }
  }
  warnings.sort((left, right) => WARNING_PRIORITY[left.kind] - WARNING_PRIORITY[right.kind])

  return {
    timeWindows,
    cliffs,
    nearestCliff,
    caches,
    nearestCache: caches[0],
    cacheLoss,
    warnings,
  }
}

/** 计费守护的摆放设置（与设置声明表的枚举同值）。 */
export type BillingGuardPlacement = "auto" | "sidebar" | "footer" | "both"

/** 响应式档位：宽屏全卡、常规紧凑、窄屏极简、极窄单 token。 */
export type BillingLayoutTier = "full" | "compact" | "minimal" | "micro"

/** 布局决议：侧栏卡与页脚条是否展示、走哪个降级档位。 */
export interface BillingLayout {
  readonly sidebar: boolean
  readonly footer: boolean
  readonly tier: BillingLayoutTier
}

/**
 * 输入：摆放设置、终端列宽、侧栏当前是否挂载（宿主未给出时按 false）。
 * 输出：`BillingLayout`。
 * 预期：`auto` 时宽屏（≥100 列）且侧栏已挂载走侧栏全卡，否则回退页脚紧凑条；
 *       `sidebar` / `footer` 固定一处，`both` 两处都展示；
 *       档位按列宽降级：≥100 full、≥60 compact、≥40 minimal、其余 micro，
 *       列宽非法/缺失按 100 列（full）处理，窄宽下两处都不溢出。
 */
export function resolveBillingLayout(
  placement: BillingGuardPlacement,
  terminalWidth: number | undefined,
  sidebarMounted = false,
): BillingLayout {
  const width =
    terminalWidth !== undefined && Number.isFinite(terminalWidth) && terminalWidth > 0 ? terminalWidth : 100
  const tier: BillingLayoutTier = width >= 100 ? "full" : width >= 60 ? "compact" : width >= 40 ? "minimal" : "micro"
  switch (placement) {
    case "sidebar":
      return { sidebar: true, footer: false, tier }
    case "footer":
      return { sidebar: false, footer: true, tier }
    case "both":
      return { sidebar: true, footer: true, tier }
    case "auto":
      return width >= 100 && sidebarMounted
        ? { sidebar: true, footer: false, tier }
        : { sidebar: false, footer: true, tier }
  }
}
