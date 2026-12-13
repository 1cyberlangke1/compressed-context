/**
 * 计费守护双槽界面：侧栏全卡（prepend 到 sidebar.content 顶部）+
 * 输入框下方紧凑状态条（prompt.footer.status）。
 *
 * 输入：TUI 上下文 + 会话 + 设置（开关与摆放）+ 组件挂载时的初始 `now`。
 * 输出：按 `resolveBillingLayout` 决议展示的卡片/状态条；开关关或摆放不含当前槽时不渲染。
 * 预期：token 总量取服务端已发布的绝不低估统计（`estimatedTotal`，锚定口径），
 *       缓存锚点取缓存样本的采样时刻，模型切换在本组件内跟踪上一个模型；
 *       倒计时每秒刷新；宽度不足 100 列时自动改走页脚，60/40 列以下逐级降级，
 *       文本按显示列宽截断（含 CJK 双宽），数值不被折行拆开；
 *       用户规则文件只在挂载时异步加载一次，失败回退内置规则。
 */

import type { Context } from "@opencode/plugin/tui/context"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"

import { resolveMessages, type Messages } from "../../i18n/index.ts"
import {
  evaluateBillingGuard,
  formatBillingClock,
  formatBillingDuration,
  resolveBillingLayout,
  type BillingGuardState,
  type BillingLayoutTier,
} from "../../shared/billing-guard.ts"
import {
  BUILTIN_BILLING_RULES,
  loadBillingRules,
  type BillingModelIdentity,
  type BillingRule,
} from "../../shared/billing-rules.ts"
import { truncateDisplayWidth } from "../../shared/display-width.ts"
import { formatTokens } from "../../shared/format.ts"
import { localeArgument, type Settings } from "../../shared/settings.ts"
import type { UpdateSettings } from "../types.ts"
import { usePanelData } from "./data-scoped.ts"

type Theme = Context["theme"]
type BillingCopy = Messages["billing"]

/** 一段状态文本 + 颜色（主题 token）。 */
interface BillingSegment {
  readonly text: string
  readonly fg: Theme["text"]["base"]
}

/** 一个展示行：一行内的多个独立文本片段（flexWrap 时整段换行、数值不拆开）。 */
interface BillingRow {
  readonly key: string
  readonly segments: readonly BillingSegment[]
}

/**
 * 侧栏卡是否已挂载的进程内计数（同文件两个槽共享）。
 * 输入：无（模块级信号）。
 * 输出：当前已挂载的侧栏卡数量。
 * 预期：`auto` 宽屏时页脚据此让位；侧栏被宿主收起时卡不挂载、计数归零，页脚自动接管。
 */
const [sidebarCards, setSidebarCards] = createSignal(0)

/**
 * 输入：评估状态 + 文案 + 主题。
 * 输出：时间窗行片段；没有命中规则时为空数组。
 * 预期：窗内按标签着色（低谷绿、高峰黄），窗外灰；倒计时单独成段。
 */
function timeSegments(state: BillingGuardState, copy: BillingCopy, theme: Theme): readonly BillingSegment[] {
  const first = state.timeWindows[0]
  if (first === undefined) return []
  const label = first.inWindow
    ? first.windowLabel === "off-peak"
      ? copy.offPeak(first.label)
      : copy.peak(first.label)
    : copy.standard(first.label)
  const fg =
    first.inWindow && first.windowLabel === "off-peak"
      ? theme.text.feedback.success.base
      : first.inWindow
        ? theme.text.feedback.warning.base
        : theme.text.muted
  const segments: BillingSegment[] = [{ text: label, fg }]
  if (first.secondsToNextTransition !== undefined) {
    segments.push({ text: copy.rateIn(formatBillingDuration(first.secondsToNextTransition)), fg: theme.text.muted })
  }
  return segments
}

/**
 * 输入：评估状态 + 文案 + 主题。
 * 输出：最近悬崖行片段；没有命中规则时为空数组。
 * 预期：已跨过用错误色、临近用警告色、未接近用灰色；数值单独成段不被拆开。
 */
function cliffSegments(state: BillingGuardState, copy: BillingCopy, theme: Theme): readonly BillingSegment[] {
  const cliff = state.nearestCliff
  if (cliff === undefined) return []
  const estimated = formatTokens(cliff.estimatedTokens)
  const threshold = formatTokens(cliff.thresholdTokens)
  if (cliff.status === "crossed") {
    return [{ text: copy.cliffCrossed(estimated, threshold), fg: theme.text.feedback.error.base }]
  }
  if (cliff.status === "approaching") {
    return [{ text: copy.cliffApproaching(estimated, threshold), fg: theme.text.feedback.warning.base }]
  }
  return [
    { text: copy.cliffOk(cliff.label, estimated, threshold), fg: theme.text.muted },
  ]
}

/**
 * 输入：评估状态 + 文案 + 主题。
 * 输出：最近缓存 TTL 行片段；没有锚点时为空数组。
 * 预期：已过期用错误色、临期用警告色、充裕用灰色；剩余时间用时钟文本。
 */
function cacheSegments(state: BillingGuardState, copy: BillingCopy, theme: Theme): readonly BillingSegment[] {
  const cache = state.nearestCache
  if (cache === undefined) return []
  if (cache.status === "expired") return [{ text: copy.cacheExpired, fg: theme.text.feedback.error.base }]
  if (cache.status === "expiring") {
    return [{ text: copy.cacheExpiring(formatBillingClock(cache.remainingSeconds)), fg: theme.text.feedback.warning.base }]
  }
  return [{ text: copy.cacheLeft(formatBillingClock(cache.remainingSeconds)), fg: theme.text.muted }]
}

/**
 * 输入：评估状态 + 文案 + 主题。
 * 输出：缓存丢失警告行片段；没有丢失时为空数组。
 * 预期：换模型与前缀变化都用警告色整行展示。
 */
function lossSegments(state: BillingGuardState, copy: BillingCopy, theme: Theme): readonly BillingSegment[] {
  if (state.cacheLoss === "model-switch") return [{ text: copy.modelSwitched, fg: theme.text.feedback.warning.base }]
  if (state.cacheLoss === "prefix-change") return [{ text: copy.prefixChanged, fg: theme.text.feedback.warning.base }]
  return []
}

/**
 * 输入：评估状态 + 文案 + 主题。
 * 输出：一条最具体的状态文本（最严重警告优先，其次时间窗，再次悬崖/缓存余量）。
 * 预期：窄宽降级与页脚极简档共用同一条文本，保证两处口径一致。
 */
function worstSummary(state: BillingGuardState, copy: BillingCopy, theme: Theme): BillingSegment {
  const warning = state.warnings[0]
  if (warning !== undefined) {
    switch (warning.kind) {
      case "cache-expired":
        return { text: copy.cacheExpired, fg: theme.text.feedback.error.base }
      case "cliff-crossed":
        return {
          text:
            warning.thresholdTokens === undefined || warning.estimatedTokens === undefined
              ? copy.shortCliff
              : copy.cliffCrossed(formatTokens(warning.estimatedTokens), formatTokens(warning.thresholdTokens)),
          fg: theme.text.feedback.error.base,
        }
      case "model-switch":
        return { text: copy.modelSwitched, fg: theme.text.feedback.warning.base }
      case "prefix-change":
        return { text: copy.prefixChanged, fg: theme.text.feedback.warning.base }
      case "cache-expiring":
        return {
          text: copy.cacheExpiring(formatBillingClock(warning.remainingSeconds ?? 0)),
          fg: theme.text.feedback.warning.base,
        }
      case "cliff-approaching":
        return {
          text:
            warning.thresholdTokens === undefined || warning.estimatedTokens === undefined
              ? copy.shortCliff
              : copy.cliffApproaching(formatTokens(warning.estimatedTokens), formatTokens(warning.thresholdTokens)),
          fg: theme.text.feedback.warning.base,
        }
    }
  }
  const time = timeSegments(state, copy, theme)
  const firstTime = time[0]
  if (firstTime !== undefined) return firstTime
  const cliff = cliffSegments(state, copy, theme)
  const firstCliff = cliff[0]
  if (firstCliff !== undefined) return firstCliff
  const cache = cacheSegments(state, copy, theme)
  const firstCache = cache[0]
  if (firstCache !== undefined) return firstCache
  return { text: copy.title, fg: theme.text.muted }
}

/**
 * 输入：TUI 上下文 + 会话（可缺省，页脚槽可能拿不到）+ 设置。
 * 输出：文案、主题、评估状态访问器与布局相关原始量（开关、宽度）。
 * 预期：会话缺失时面板数据按空会话请求并由 RPC 侧失败回空（评估仍按当前模型跑出来）；
 *       规则文件只加载一次（挂载时），模型切换在本组件内跟踪上一模型；
 *       `now` 每秒推进一次，倒计时随之刷新，卸载时清理定时器。
 */
function useBillingGuard(props: {
  readonly context: Context
  readonly sessionID: string | undefined
  readonly settings: Settings
}): {
  readonly theme: Theme
  readonly copy: () => BillingCopy
  readonly state: () => BillingGuardState | undefined
  readonly terminalWidth: () => number
} {
  const theme = props.context.theme
  const copy = createMemo(() => resolveMessages(localeArgument(props.settings.locale)).billing)
  const route = props.context.ui.router.current()
  const sessionID = props.sessionID ?? (route.type === "session" ? route.sessionID : "")
  const statsData = usePanelData({
    context: props.context,
    sessionID,
    settings: () => props.settings,
    scope: "context",
  })
  const cacheData = usePanelData({
    context: props.context,
    sessionID,
    settings: () => props.settings,
    scope: "cache",
  })

  const [rules, setRules] = createSignal<readonly BillingRule[]>(BUILTIN_BILLING_RULES)
  const [now, setNow] = createSignal(Date.now())
  const [modelSwitch, setModelSwitch] = createSignal<{ readonly from: BillingModelIdentity } | undefined>(undefined)
  let lastModel: BillingModelIdentity | undefined

  createEffect(() => {
    let cancelled = false
    void loadBillingRules().then((loaded) => {
      if (!cancelled) setRules(loaded)
    })
    onCleanup(() => {
      cancelled = true
    })
  })

  createEffect(() => {
    if (!props.settings.billingGuardEnabled) return
    const timer = setInterval(() => {
      setNow(Date.now())
    }, 1000)
    const unrefable: { readonly unref?: () => void } = timer
    unrefable.unref?.()
    onCleanup(() => {
      clearInterval(timer)
    })
  })

  const currentModel = createMemo(() => {
    const current = props.context.ui.model.current()
    return current === undefined ? undefined : { providerID: current.providerID, id: current.modelID }
  })

  // 跟踪上一个模型：变了就记一次切换（评估器据此报缓存丢失），同模型重复渲染不重复记。
  createEffect(() => {
    const current = currentModel()
    if (current === undefined) return
    if (
      lastModel !== undefined &&
      (lastModel.id !== current.id || lastModel.providerID !== current.providerID)
    ) {
      setModelSwitch({ from: lastModel })
    }
    lastModel = current
  })

  const state = createMemo((): BillingGuardState | undefined => {
    if (!props.settings.billingGuardEnabled) return undefined
    // 提示缓存的 TTL 随最近一次命中刷新：只取最新一个有缓存命中的样本作为活跃锚点，
    // 避免把二十分钟前的历史旧样本算成「已过期」导致永久红字误报。
    let latestCachedAt: number | undefined
    for (const sample of cacheData.cache()) {
      if (sample.cached > 0 && (latestCachedAt === undefined || sample.at > latestCachedAt)) {
        latestCachedAt = sample.at
      }
    }
    const anchors = latestCachedAt === undefined ? [] : [{ at: latestCachedAt }]
    const previous = modelSwitch()?.from
    return evaluateBillingGuard({
      now: now(),
      model: currentModel(),
      estimatedTokens: statsData.stats()?.estimatedTotal,
      cacheAnchors: anchors,
      ...(previous === undefined ? {} : { previousModel: previous }),
      rules: rules(),
    })
  })

  return {
    theme,
    copy,
    state,
    terminalWidth: () => props.context.renderer.width,
  }
}

/**
 * 输入：行列表。
 * 输出：侧栏卡的行（时间窗 / 缓存丢失 / 悬崖 / 缓存）独立元素列。
 * 预期：每行 `flexWrap` 且每个片段是独立 `<text>`，窄宽时整段换行、数值不被拆开。
 */
function BillingRows(props: { readonly rows: readonly BillingRow[] }) {
  return (
    <For each={props.rows}>
      {(row) => (
        <box flexDirection="row" flexWrap="wrap" columnGap={1} height={1}>
          <For each={row.segments}>{(segment) => <text fg={segment.fg}>{segment.text}</text>}</For>
        </box>
      )}
    </For>
  )
}

/**
 * 输入：一行片段的可见降级档位。
 * 输出：该档位下卡片要展示的行数（full/compact 全行、minimal 两行、micro 一行）。
 * 预期：行序即重要度序（时间窗除外由调用方排好），降级只截尾不重排。
 */
function visibleRowCount(tier: BillingLayoutTier): number {
  if (tier === "full" || tier === "compact") return 99
  if (tier === "minimal") return 2
  return 1
}

/**
 * 输入：TUI 上下文 + 会话 + 设置 + 写回函数（槽位统一入参，本组件不写设置）。
 * 输出：侧栏顶部计费守护全卡；布局决议不含侧栏或开关关时渲染空。
 * 预期：`auto` 且宽屏、侧栏已挂载时显示，窄屏让给页脚；60 列以下只剩最重要行、
 *       40 列以下只剩一行最具体状态，文本按显示列宽截断不溢出侧栏。
 */
export function BillingPanel(props: {
  readonly context: Context
  readonly sessionID: string
  readonly settings: Settings
  readonly updateSettings: UpdateSettings
}) {
  const guard = useBillingGuard({ context: props.context, sessionID: props.sessionID, settings: props.settings })

  createEffect(() => {
    setSidebarCards((value) => value + 1)
    onCleanup(() => {
      setSidebarCards((value) => Math.max(0, value - 1))
    })
  })

  const layout = createMemo(() =>
    resolveBillingLayout(props.settings.billingGuardPlacement, guard.terminalWidth(), true),
  )
  const visible = createMemo(() => props.settings.billingGuardEnabled && layout().sidebar && guard.state() !== undefined)
  const rows = createMemo<readonly BillingRow[]>(() => {
    const state = guard.state()
    if (state === undefined) return []
    const theme = guard.theme
    const copy = guard.copy()
    const all: BillingRow[] = []
    const time = timeSegments(state, copy, theme)
    if (time.length > 0) all.push({ key: "time", segments: time })
    const loss = lossSegments(state, copy, theme)
    if (loss.length > 0) all.push({ key: "loss", segments: loss })
    const cliff = cliffSegments(state, copy, theme)
    if (cliff.length > 0) all.push({ key: "cliff", segments: cliff })
    const cache = cacheSegments(state, copy, theme)
    if (cache.length > 0) all.push({ key: "cache", segments: cache })
    return all
  })
  /** 窄宽档的单行摘要：只算一次，颜色与文本共用同一份结果。 */
  const summary = createMemo(() => worstSummary(guard.state() ?? emptyState(), guard.copy(), guard.theme))

  return (
    <Show when={visible()}>
      <box width="100%" flexDirection="column">
        <box flexDirection="row" height={1} gap={1}>
          <text fg={guard.theme.text.base} wrapMode="none">
            <b>{guard.copy().title}</b>
          </text>
        </box>
        <Show when={layout().tier === "minimal" || layout().tier === "micro"}>
          <box flexDirection="row" height={1}>
            <text fg={summary().fg} wrapMode="none">
              {truncateDisplayWidth(summary().text, Math.max(8, guard.terminalWidth() - 4))}
            </text>
          </box>
        </Show>
        <Show when={layout().tier === "full" || layout().tier === "compact"}>
          <BillingRows rows={rows().slice(0, visibleRowCount(layout().tier))} />
        </Show>
      </box>
    </Show>
  )
}

/** 输入：无；输出：空评估状态（组件降级兜底用）。预期：无时间窗、无悬崖、无缓存、无警告。 */
function emptyState(): BillingGuardState {
  return {
    timeWindows: [],
    cliffs: [],
    nearestCliff: undefined,
    caches: [],
    nearestCache: undefined,
    cacheLoss: undefined,
    warnings: [],
  }
}

/**
 * 输入：TUI 上下文 + 页脚给出的可选会话 + 设置 + 写回函数（槽位统一入参，本组件不写设置）。
 * 输出：输入框下方的紧凑计费状态条；布局决议不含页脚或开关关时渲染空。
 * 预期：`auto` 时侧栏卡未挂载（收起或窄屏）才接管；compact 展示最严重项 +
 *       时间窗倒计时两段，minimal 只剩最严重项，micro 单行截断到可用列宽；
 *       每段是独立 `<text>`，数值不被折行拆开。
 */
export function BillingFooter(props: {
  readonly context: Context
  readonly sessionID: string | undefined
  readonly settings: Settings
  readonly updateSettings: UpdateSettings
}) {
  const guard = useBillingGuard({ context: props.context, sessionID: props.sessionID, settings: props.settings })
  const layout = createMemo(() =>
    resolveBillingLayout(props.settings.billingGuardPlacement, guard.terminalWidth(), sidebarCards() > 0),
  )
  const visible = createMemo(() => props.settings.billingGuardEnabled && layout().footer && guard.state() !== undefined)
  const segments = createMemo<readonly BillingSegment[]>(() => {
    const state = guard.state()
    if (state === undefined) return []
    const copy = guard.copy()
    const theme = guard.theme
    const worst = worstSummary(state, copy, theme)
    if (layout().tier === "minimal" || layout().tier === "micro") return [worst]
    const segments: BillingSegment[] = [worst]
    const time = timeSegments(state, copy, theme)
    const timeLabel = time[0]?.text
    const countdown = time[1]?.text
    if (timeLabel !== undefined && timeLabel !== worst.text) {
      segments.push({ text: timeLabel, fg: time[0]?.fg ?? theme.text.muted })
    }
    if (countdown !== undefined) segments.push({ text: countdown, fg: theme.text.muted })
    return segments
  })

  return (
    <Show when={visible()}>
      <Show
        when={layout().tier === "micro"}
        fallback={
          <box flexDirection="row" flexWrap="wrap" columnGap={1} height={1}>
            <For each={segments()}>
              {(segment) => (
                <text fg={segment.fg} wrapMode={layout().tier === "minimal" ? "none" : "word"}>
                  {layout().tier === "minimal"
                    ? truncateDisplayWidth(segment.text, Math.max(8, guard.terminalWidth() - 2))
                    : segment.text}
                </text>
              )}
            </For>
          </box>
        }
      >
        <box flexDirection="row" height={1}>
          <text fg={segments()[0]?.fg ?? guard.theme.text.muted} wrapMode="none">
            {truncateDisplayWidth(segments()[0]?.text ?? "", Math.max(8, guard.terminalWidth() - 2))}
          </text>
        </box>
      </Show>
    </Show>
  )
}
