/**
 * 侧边栏高优实时进度组件：
 *   1. `CompactionProgressPanel`（priority 12，紧跟上下文占用下方）：
 *      炫彩彩虹渐变渐近安慰进度条，显示当前“从什么压缩成什么”（如 `原文→T1`、`T1×3→T2`），
 *      先快后慢逼近本阶段 90%，每次请求成功瞬间跃进，受 `showCompactionProgress` 开关控制；
 *   2. `MigrationProgressPanel`（priority 15）：
 *      历史 KV 索引迁移到独立 SQLite FTS5 时的实时进度条，仅迁移中显示，完成后自动隐藏。
 */

import type { Context } from "@opencode/plugin/tui/context"
import { createEffect, createMemo, createSignal, For, onCleanup, Show, type JSX } from "solid-js"

import { resolveMessages } from "../../i18n/index.ts"
import { displayWidth, truncateDisplay } from "../../shared/display-width.ts"
import type { CompactionProgressPayload, MigrationProgressPayload, ProgressGroupKind, ProgressGroupPayload } from "../../shared/rpc.ts"
import { contextRpc, rpcLocation } from "../../shared/rpc.ts"
import { localeArgument, type Settings } from "../../shared/settings.ts"
import { mix, toHex, type Rgb } from "../chart/color.ts"

/** 炫彩彩虹闭合渐变色带：青 → 蓝 → 紫 → 粉 → 橙 → 金 → 碧绿 → 青（首尾同色，循环流动无硬切缝）。 */
const RAINBOW_STOPS: readonly Rgb[] = [
  [0x22, 0xd3, 0xee], // cyan
  [0x60, 0xa5, 0xfa], // sky-blue
  [0xa7, 0x8b, 0xfa], // violet
  [0xf4, 0x72, 0xb6], // pink
  [0xfb, 0x92, 0x3c], // coral-orange
  [0xfb, 0xbf, 0x24], // amber-gold
  [0x34, 0xd3, 0x99], // emerald-mint
  [0x22, 0xd3, 0xee], // cyan (closed loop)
]

/** 1/8 格亚字符填充块：让进度前沿平滑推进，避免整格跳变。 */
const PARTIAL_BLOCKS = [" ", "▏", "▎", "▍", "▌", "▋", "▊", "▉"] as const

/** 将任意相位归一化到 [0, 1)，支持向左或向右平滑循环流动。 */
function wrapUnit(value: number): number {
  if (!Number.isFinite(value)) return 0
  return ((value % 1) + 1) % 1
}

/**
 * 输入：0..1 的归一化位置。
 * 输出：彩虹渐变色带上的平滑 RGB 十六进制色值。
 */
export function rainbowColorAt(position: number): string {
  const clamped = Number.isFinite(position) ? Math.min(1, Math.max(0, position)) : 0
  const maxIndex = RAINBOW_STOPS.length - 1
  const scaled = clamped * maxIndex
  const left = Math.min(maxIndex, Math.floor(scaled))
  const right = Math.min(maxIndex, left + 1)
  const factor = scaled - left
  const fallback: Rgb = [0x38, 0xbd, 0xf8]
  const from = RAINBOW_STOPS[left] ?? fallback
  const to = RAINBOW_STOPS[right] ?? fallback
  return toHex(mix(from, to, factor))
}

/**
 * 输入：当前压缩进度快照 + 当前时间戳（ms）。
 * 输出：0..0.98 的安慰进度比例。
 * 预期：每完成一个阶段立刻跃进到 `completedStages / estimatedStages`；
 *       在等待模型返回的当前阶段内，先快后慢按指数渐近逼近本段 90%，永不卡死在 100%。
 */
export function comfortProgressRatio(progress: CompactionProgressPayload, nowMs: number): number {
  const total = Number.isFinite(progress.estimatedStages) ? Math.max(1, progress.estimatedStages) : 1
  const rawCompleted = Number.isFinite(progress.completedStages) ? progress.completedStages : 0
  const completed = Math.min(total - 1, Math.max(0, rawCompleted))
  const stageSpan = 1 / total
  const safeNow = Number.isFinite(nowMs) ? nowMs : 0
  const safeStart = Number.isFinite(progress.stageStartedAt) ? progress.stageStartedAt : safeNow
  const elapsedSec = Math.max(0, (safeNow - safeStart) / 1000)
  // 双曲渐近（半程 25 秒）：前 10 秒约 29%，25 秒约 49%，60 秒约 67%，120 秒约 79%，持续变慢但长任务仍在推进、永不到 100%。
  const intra = 0.96 * (elapsedSec / (elapsedSec + 25))
  return Math.min(0.98, 0.03 + 0.95 * (completed / total + stageSpan * intra))
}

/**
 * 输入：压缩进度 + 源原文本地化词（如 "原文" / "Raw"）。
 * 输出：紧凑不溢出的动作描述（如 `原文→T1`、`T1×3→T2`、`T2→T3`）。
 */
export function formatCompactionTransition(
  progress: CompactionProgressPayload,
  rawLabel: string,
): string {
  if (progress.kind === "fold" || progress.fromTier <= 0) {
    return `${rawLabel}→[T${Math.max(1, progress.toTier).toString()}]`
  }
  const count = progress.sourceCount > 1 ? `×${progress.sourceCount.toString()}` : ""
  return `[T${progress.fromTier.toString()}]${count}→[T${Math.max(progress.fromTier, progress.toTier).toString()}]`
}

/** 客户端进度条过期兜底时长：若后端崩溃/断连未发 active=false，自动隐藏并停止定时器。 */
const COMPACTION_STALE_TTL_MS = 180_000
const MIGRATION_STALE_TTL_MS = 120_000

/** 计算进度条可用格数，确保手机 Termux 窄屏绝不折行。 */
function computeBarCells(terminalWidth: number | undefined): number {
  if (terminalWidth === undefined || terminalWidth <= 0) return 14
  if (terminalWidth <= 28) return 6
  // 侧边栏通常占 ~28-36 列；极窄屏（<= 44 列）限制在 10 格，宽屏给 14-18 格。
  if (terminalWidth <= 44) return 10
  if (terminalWidth <= 70) return 14
  return 18
}

function maxHeaderWidth(terminalWidth: number | undefined): number {
  return Math.max(16, (terminalWidth !== undefined && terminalWidth > 0 ? terminalWidth : 32) - 2)
}

function useRainbowPhase(visible: () => boolean): () => number {
  const [now, setNow] = createSignal(Date.now())
  createEffect(() => {
    if (!visible()) return
    setNow(Date.now())
    const timer = setInterval(() => {
      setNow(Date.now())
    }, 80)
    onCleanup(() => {
      clearInterval(timer)
    })
  })
  return createMemo(() => (now() / 2400) % 1)
}

function useLiveProgress<T extends { readonly active: boolean }>(params: {
  readonly context: Context
  readonly disabled: boolean
  readonly sessionID?: () => string
  readonly load: (rpc: ReturnType<typeof contextRpc>, loc: ReturnType<typeof rpcLocation>) => Promise<{ readonly progress?: T | undefined }>
  readonly subscribe: (rpc: ReturnType<typeof contextRpc>, onData: (data: T) => void) => () => void
  readonly onActive?: (data: T) => void
  readonly onInactive?: () => void
  readonly deps?: () => unknown
}) {
  const [live, setLive] = createSignal<T | undefined>(undefined)

  createEffect(() => {
    if (params.disabled) return
    params.deps?.()
    setLive(undefined)
    params.onInactive?.()
    const rpc = contextRpc(params.context.client)
    const loc = rpcLocation(params.context, params.sessionID?.())
    let cancelled = false
    let eventReceived = false

    const apply = (data: T | undefined): void => {
      if (data?.active) {
        setLive(() => data)
        params.onActive?.(data)
      } else {
        setLive(undefined)
        params.onInactive?.()
      }
    }

    void params.load(rpc, loc)
      .then((res) => { if (!cancelled && !eventReceived) apply(res.progress) })
      .catch(() => undefined)

    const off = params.subscribe(rpc, (data) => {
      eventReceived = true
      apply(data)
    })

    onCleanup(() => {
      cancelled = true
      off()
    })
  })

  return [live, setLive] as const
}

/** 渲染一行炫彩渐变进度条 + 百分比（纯视图组件，便于测试与复查）。 */
export function RainbowBarView(props: {
  readonly title: string
  readonly badge: string
  readonly ratio: number
  readonly cells: number
  readonly mutedColor: string | Context["theme"]["text"]["muted"]
  readonly titleColor: string | Context["theme"]["text"]["base"]
  readonly phaseOffset?: number
  readonly maxHeaderWidth?: number
}): JSX.Element {
  const clamped = createMemo(() => (Number.isFinite(props.ratio) ? Math.min(1, Math.max(0, props.ratio)) : 0))
  const cellCount = createMemo(() => (Number.isFinite(props.cells) ? Math.max(4, Math.floor(props.cells)) : 12))
  const exactFilled = createMemo(() => clamped() * cellCount())
  const fullCells = createMemo(() => Math.floor(exactFilled()))
  const partialIndex = createMemo(() => Math.floor((exactFilled() - fullCells()) * 8))
  const indices = createMemo(() => Array.from({ length: cellCount() }, (_, i) => i))
  const headerPadRight = createMemo(() => (cellCount() >= 10 ? 2 : 0))
  const titleChars = createMemo(() => {
    const title = props.maxHeaderWidth === undefined || props.maxHeaderWidth <= 0
      ? props.title
      : truncateDisplay(props.title, Math.max(0, props.maxHeaderWidth - displayWidth(props.badge) - headerPadRight() - 1))
    return Array.from(title)
  })
  const colorAt = (idx: number, length: number): string =>
    rainbowColorAt(wrapUnit(idx / Math.max(1, length - 1) - (props.phaseOffset ?? 0)))

  return (
    <box width="100%" flexDirection="column">
      <box width="100%" flexDirection="row" justifyContent="space-between" paddingRight={headerPadRight()} height={1}>
        <text fg={props.titleColor}>
          <For each={titleChars()}>
            {(ch, idx) => <span style={{ fg: colorAt(idx(), titleChars().length) }}><b>{ch}</b></span>}
          </For>
        </text>
        <text fg={rainbowColorAt(wrapUnit(0.85 - (props.phaseOffset ?? 0)))}>{props.badge}</text>
      </box>
      <box width="100%" flexDirection="row" gap={1} height={1}>
        <text>
          <For each={indices()}>
            {(idx) => {
              const activeCell = () => idx < fullCells() || (idx === fullCells() && partialIndex() > 0)
              const glyph = () =>
                idx < fullCells()
                  ? "█"
                  : idx === fullCells() && partialIndex() > 0
                    ? (PARTIAL_BLOCKS[partialIndex()] ?? "█")
                    : "░"
              return (
                <span style={{ fg: activeCell() ? colorAt(idx, cellCount()) : props.mutedColor }}>
                  {glyph()}
                </span>
              )
            }}
          </For>
        </text>
        <text fg={rainbowColorAt(wrapUnit(clamped() - (props.phaseOffset ?? 0)))}>{`${Math.round(clamped() * 100).toString().padStart(3, " ")}%`}</text>
      </box>
    </box>
  )
}

/** 侧边栏压缩炫彩渐近安慰进度条（priority 12，紧跟上下文占用下方）。 */
export function CompactionProgressPanel(props: {
  readonly context: Context
  readonly sessionID: string
  readonly settings: Settings
  /** 可选注入进度（供 TUI 单测直接驱动渲染）。 */
  readonly overrideProgress?: () => CompactionProgressPayload | undefined
}): JSX.Element {
  const theme = props.context.theme
  const copy = createMemo(() => resolveMessages(localeArgument(props.settings.locale)))
  const [lastReceivedAt, setLastReceivedAt] = createSignal(0)
  const [now, setNow] = createSignal(Date.now())

  const [liveProgress, setLiveProgress] = useLiveProgress<CompactionProgressPayload>({
    context: props.context,
    disabled: props.overrideProgress !== undefined,
    sessionID: () => props.sessionID,
    deps: () => props.sessionID,
    load: (rpc, loc) => rpc.compactionProgressGet({ sessionID: props.sessionID }, loc),
    subscribe: (rpc, onData) =>
      rpc.events.on("compactionProgress", (event) => {
        // 严格按 sessionID 隔离，绝不串会话！
        if (event.data.sessionID !== props.sessionID) return
        onData(event.data)
        setNow(Date.now())
      }),
    onActive: () => { setLastReceivedAt(Date.now()) },
    onInactive: () => { setLastReceivedAt(0) },
  })

  const progress = createMemo(() =>
    props.overrideProgress !== undefined ? props.overrideProgress() : liveProgress(),
  )
  const visible = createMemo(
    () => props.settings.enabled && props.settings.showCompactionProgress && progress()?.active === true,
  )

  // 仅在压缩活跃且开关开启时才启动 80ms (~12.5fps) 丝滑动画帧，平时零定时器开销；若后端失联超时自动隐藏并停表！
  createEffect(() => {
    if (!visible()) return
    setNow(Date.now())
    const timer = setInterval(() => {
      const currentNow = Date.now()
      setNow(currentNow)
      if (props.overrideProgress === undefined) {
        const updated = lastReceivedAt()
        if (updated > 0 && (currentNow < updated || currentNow - updated > COMPACTION_STALE_TTL_MS)) setLiveProgress(undefined)
      }
    }, 80)
    onCleanup(() => { clearInterval(timer) })
  })

  const ratio = createMemo(() => {
    const current = progress()
    return current === undefined ? 0 : comfortProgressRatio(current, now())
  })
  const phaseShift = createMemo(() => (now() / 2400) % 1)
  const cells = createMemo(() => computeBarCells(props.context.renderer.width))

  return (
    <Show when={visible() ? progress() : undefined}>
      {(current) => (
        <RainbowBarView
          title={`${copy().progress.compacting} ${formatCompactionTransition(current(), copy().progress.rawSource)}`}
          badge={`${current().stageIndex.toString()}/${Math.max(current().stageIndex, current().estimatedStages).toString()}`}
          ratio={ratio()}
          cells={cells()}
          mutedColor={theme.text.muted}
          titleColor={theme.text.base}
          phaseOffset={phaseShift()}
          maxHeaderWidth={maxHeaderWidth(props.context.renderer.width)}
        />
      )}
    </Show>
  )
}

/** 侧边栏历史索引迁移实时进度条（priority 15，仅迁移中显示）。 */
export function MigrationProgressPanel(props: {
  readonly context: Context
  readonly settings: Settings
  /** 可选注入进度（供 TUI 单测直接驱动渲染）。 */
  readonly overrideProgress?: () => MigrationProgressPayload | undefined
}): JSX.Element {
  const theme = props.context.theme
  const copy = createMemo(() => resolveMessages(localeArgument(props.settings.locale)))
  let staleTimer: ReturnType<typeof setTimeout> | undefined
  const clearStale = (): void => {
    if (staleTimer !== undefined) clearTimeout(staleTimer)
    staleTimer = undefined
  }
  onCleanup(clearStale)

  const [liveMigration, setLiveMigration] = useLiveProgress<MigrationProgressPayload>({
    context: props.context,
    disabled: props.overrideProgress !== undefined,
    load: (rpc, loc) => rpc.migrationProgressGet({}, loc),
    subscribe: (rpc, onData) => rpc.events.on("migrationProgress", (event) => { onData(event.data) }),
    onActive: () => {
      clearStale()
      staleTimer = setTimeout(() => { setLiveMigration(undefined) }, MIGRATION_STALE_TTL_MS)
    },
    onInactive: clearStale,
  })

  const migration = createMemo(() =>
    props.overrideProgress !== undefined ? props.overrideProgress() : liveMigration(),
  )
  const visible = createMemo(
    () => props.settings.enabled && props.settings.showBackgroundProgress && migration()?.active === true,
  )
  const phaseShift = useRainbowPhase(visible)
  const cells = createMemo(() => computeBarCells(props.context.renderer.width))

  return (
    <Show when={visible() ? migration() : undefined}>
      {(current) => {
        const done = () => {
          const migrated = Number.isFinite(current().migrated) ? Math.max(0, current().migrated) : 0
          const failed = Number.isFinite(current().failed) ? Math.max(0, current().failed) : 0
          return migrated + failed
        }
        const total = () => (Number.isFinite(current().total) ? Math.max(1, current().total) : 1)
        return (
          <RainbowBarView
            title={copy().progress.migrating}
            badge={`${done().toString()}/${total().toString()}`}
            ratio={Math.min(1, done() / total())}
            cells={cells()}
            mutedColor={theme.text.muted}
            titleColor={theme.text.feedback.info.base}
            phaseOffset={phaseShift()}
            maxHeaderWidth={maxHeaderWidth(props.context.renderer.width)}
          />
        )
      }}
    </Show>
  )
}

/** 侧边栏统一分组后台进度面板：自动按任务分组展示索引构建、模型下载、迁移、检索等耗时操作。 */
export function GroupedProgressPanel(props: {
  readonly context: Context
  readonly sessionID: string
  readonly settings: Settings
  /** 可选注入进度列表（供 TUI 单测直接驱动渲染）。 */
  readonly overrideItems?: () => readonly ProgressGroupPayload[]
}): JSX.Element {
  const theme = props.context.theme
  const copy = createMemo(() => resolveMessages(localeArgument(props.settings.locale)))
  const [liveItems, setLiveItems] = createSignal<readonly ProgressGroupPayload[]>([])

  createEffect(() => {
    if (props.overrideItems !== undefined) return
    // 同步读取 sessionID 让 SolidJS 追踪会话切换并重新拉取该会话的分组进度。
    const currentSessionID = props.sessionID
    const rpc = contextRpc(props.context.client)
    const loc = rpcLocation(props.context, currentSessionID)
    let cancelled = false

    const latestOrder = new Map<string, { readonly seq: number; readonly updatedAt: number; readonly active: boolean }>()
    const lastReceivedAt = new Map<string, number>()
    const switchedAt = Date.now()
    setLiveItems((prev) => {
      const kept = prev.filter((entry) => entry.sessionID === undefined || entry.sessionID === currentSessionID)
      for (const entry of kept) {
        if (entry.sessionID === undefined && entry.active) {
          lastReceivedAt.set(entry.id, switchedAt)
          latestOrder.set(entry.id, { seq: entry.seq ?? 0, updatedAt: entry.updatedAt, active: entry.active })
        }
      }
      return kept
    })

    const isStaleUpdate = (item: ProgressGroupPayload): boolean => {
      const seen = latestOrder.get(item.id)
      if (seen === undefined) return false
      if (item.seq !== undefined && seen.seq > 0) {
        if (item.seq < seen.seq) return true
        if (item.seq === seen.seq && item.active && !seen.active) return true
        return false
      }
      if (item.updatedAt < seen.updatedAt) return true
      if (item.updatedAt === seen.updatedAt && item.active && !seen.active) return true
      return false
    }

    const applyItem = (item: ProgressGroupPayload): void => {
      if (item.sessionID !== undefined && item.sessionID !== currentSessionID) return
      if (isStaleUpdate(item)) return
      latestOrder.set(item.id, {
        seq: item.seq ?? 0,
        updatedAt: item.updatedAt,
        active: item.active,
      })
      if (item.active) {
        lastReceivedAt.set(item.id, Date.now())
      } else {
        lastReceivedAt.delete(item.id)
      }
      setLiveItems((prev) => {
        const rest = prev.filter((entry) => entry.id !== item.id)
        return item.active ? [...rest, item] : rest
      })
    }

    const sweepTimer = setInterval(() => {
      const now = Date.now()
      const expired = new Set<string>()
      for (const [id, receivedAt] of lastReceivedAt.entries()) {
        if (now < receivedAt || now - receivedAt > MIGRATION_STALE_TTL_MS) {
          expired.add(id)
          lastReceivedAt.delete(id)
          latestOrder.delete(id)
        }
      }
      if (expired.size > 0) {
        setLiveItems((prev) => prev.filter((entry) => !expired.has(entry.id)))
      }
    }, 15_000)

    const off = rpc.events.on("groupProgress", (event) => {
      applyItem(event.data)
    })

    void rpc.groupProgressGet({}, loc)
      .then((res) => {
        if (cancelled) return
        for (const item of res.items) {
          applyItem(item)
        }
      })
      .catch(() => undefined)

    onCleanup(() => {
      cancelled = true
      clearInterval(sweepTimer)
      off()
    })
  })

  const items = createMemo(() => {
    const raw = props.overrideItems !== undefined ? props.overrideItems() : liveItems()
    return raw.filter((item) => item.active && (item.sessionID === undefined || item.sessionID === props.sessionID))
  })

  const grouped = createMemo(() => {
    const byGroup = new Map<ProgressGroupKind, ProgressGroupPayload[]>()
    for (const item of items()) {
      const list = byGroup.get(item.group) ?? []
      list.push(item)
      byGroup.set(item.group, list)
    }
    return [...byGroup.entries()]
  })

  const visible = createMemo(
    () => props.settings.enabled && props.settings.showBackgroundProgress && grouped().length > 0,
  )
  const phaseShift = useRainbowPhase(visible)
  const cells = createMemo(() => computeBarCells(props.context.renderer.width))

  return (
    <Show when={visible()}>
      <box width="100%" flexDirection="column" gap={0}>
        <For each={grouped()}>
          {([group, groupItems]) => (
            <box width="100%" flexDirection="column">
              <text fg={theme.text.muted}>
                <b>{({
                  compaction: copy().progress.groups.compaction,
                  indexing: copy().progress.groups.indexing,
                  model: copy().progress.groups.model,
                  migration: copy().progress.groups.migration,
                  search: copy().progress.groups.search,
                })[group]}</b>
              </text>
              <For each={groupItems}>
                {(item) => (
                  <RainbowBarView
                    title={item.label}
                    badge={item.badge}
                    ratio={item.ratio}
                    cells={cells()}
                    mutedColor={theme.text.muted}
                    titleColor={theme.text.feedback.info.base}
                    phaseOffset={phaseShift()}
                    maxHeaderWidth={maxHeaderWidth(props.context.renderer.width)}
                  />
                )}
              </For>
            </box>
          )}
        </For>
      </box>
    </Show>
  )
}
