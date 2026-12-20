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
import type { CompactionProgressPayload, MigrationProgressPayload } from "../../shared/rpc.ts"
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
  return ((value % 1) + 1) % 1
}

/**
 * 输入：0..1 的归一化位置。
 * 输出：彩虹渐变色带上的平滑 RGB 十六进制色值。
 */
export function rainbowColorAt(position: number): string {
  const clamped = Math.min(1, Math.max(0, position))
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
  const total = Math.max(1, progress.estimatedStages)
  const completed = Math.min(total - 1, Math.max(0, progress.completedStages))
  const stageSpan = 1 / total
  const elapsedSec = Math.max(0, (nowMs - progress.stageStartedAt) / 1000)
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
export const COMPACTION_STALE_TTL_MS = 180_000
export const MIGRATION_STALE_TTL_MS = 120_000

/** 估算终端视觉列宽（CJK 全角/Emoji 按 2 列计，其余按 1 列计）。 */
function visualWidth(text: string): number {
  let width = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    width += code >= 0x1100 && (code <= 0x115f || code >= 0x2e80) ? 2 : 1
  }
  return width
}

/** 按最大视觉列宽截断文本（CJK 友好，超限时补省略号）。 */
export function truncateVisual(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ""
  if (visualWidth(text) <= maxWidth) return text
  if (maxWidth === 1) return "…"
  let out = ""
  let used = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    const w = code >= 0x1100 && (code <= 0x115f || code >= 0x2e80) ? 2 : 1
    if (used + w > maxWidth - 1) break
    out += ch
    used += w
  }
  return `${out}…`
}

/** 计算进度条可用格数，确保手机 Termux 窄屏绝不折行。 */
function computeBarCells(terminalWidth: number | undefined): number {
  if (terminalWidth === undefined || terminalWidth <= 0) return 14
  if (terminalWidth <= 28) return 6
  // 侧边栏通常占 ~28-36 列；极窄屏（<= 44 列）限制在 10 格，宽屏给 14-18 格。
  if (terminalWidth <= 44) return 10
  if (terminalWidth <= 70) return 14
  return 18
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
  const clamped = createMemo(() => Math.min(1, Math.max(0, props.ratio)))
  const percentText = createMemo(() => `${Math.round(clamped() * 100).toString().padStart(3, " ")}%`)
  const cellCount = createMemo(() => Math.max(4, props.cells))
  const exactFilled = createMemo(() => clamped() * cellCount())
  const fullCells = createMemo(() => Math.floor(exactFilled()))
  const partialIndex = createMemo(() => Math.floor((exactFilled() - fullCells()) * 8))
  const indices = createMemo(() => Array.from({ length: cellCount() }, (_, i) => i))
  const headerPadRight = createMemo(() => (cellCount() >= 10 ? 2 : 0))
  const displayTitle = createMemo(() => {
    if (props.maxHeaderWidth === undefined || props.maxHeaderWidth <= 0) return props.title
    const badgeWidth = visualWidth(props.badge)
    const available = Math.max(4, props.maxHeaderWidth - badgeWidth - headerPadRight() - 1)
    return truncateVisual(props.title, available)
  })
  const titleChars = createMemo(() => Array.from(displayTitle()))

  return (
    <box width="100%" flexDirection="column">
      <box
        width="100%"
        flexDirection="row"
        justifyContent="space-between"
        paddingRight={headerPadRight()}
        height={1}
      >
        <text fg={props.titleColor}>
          <For each={titleChars()}>
            {(ch, idx) => {
              const pos = () => {
                const denom = Math.max(1, titleChars().length - 1)
                const shift = props.phaseOffset ?? 0
                return wrapUnit(idx() / denom - shift)
              }
              return (
                <span style={{ fg: rainbowColorAt(pos()) }}>
                  <b>{ch}</b>
                </span>
              )
            }}
          </For>
        </text>
        <text fg={rainbowColorAt(wrapUnit(0.85 - (props.phaseOffset ?? 0)))}>{props.badge}</text>
      </box>
      <box width="100%" flexDirection="row" gap={1} height={1}>
        <text>
          <For each={indices()}>
            {(idx) => {
              const glyph = () => {
                if (idx < fullCells()) return "█"
                if (idx === fullCells() && partialIndex() > 0) return PARTIAL_BLOCKS[partialIndex()] ?? "█"
                return "░"
              }
              const activeCell = () => idx < fullCells() || (idx === fullCells() && partialIndex() > 0)
              const pos = () => {
                const denom = Math.max(1, indices().length - 1)
                const base = idx / denom
                const shift = props.phaseOffset ?? 0
                return wrapUnit(base - shift)
              }
              return (
                <span style={{ fg: activeCell() ? rainbowColorAt(pos()) : props.mutedColor }}>
                  {glyph()}
                </span>
              )
            }}
          </For>
        </text>
        <text fg={rainbowColorAt(clamped())}>{percentText()}</text>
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
  const [liveProgress, setLiveProgress] = createSignal<CompactionProgressPayload | undefined>(undefined)
  const [lastReceivedAt, setLastReceivedAt] = createSignal<number>(0)
  const [now, setNow] = createSignal(Date.now())

  createEffect(() => {
    if (props.overrideProgress !== undefined) return
    const sid = props.sessionID
    const rpc = contextRpc(props.context.client)
    const loc = rpcLocation(props.context)
    let cancelled = false
    let eventReceived = false

    void rpc
      .compactionProgressGet({ sessionID: sid }, loc)
      .then((res) => {
        if (cancelled || eventReceived) return
        if (res.progress?.active) {
          setLiveProgress(res.progress)
          setLastReceivedAt(Date.now())
        } else {
          setLiveProgress(undefined)
        }
      })
      .catch(() => undefined)

    const off = rpc.events.on("compactionProgress", (event) => {
      // 严格按 sessionID 隔离，绝不串会话！
      if (event.data.sessionID !== sid) return
      eventReceived = true
      setLiveProgress(event.data.active ? event.data : undefined)
      setLastReceivedAt(Date.now())
      setNow(Date.now())
    })

    onCleanup(() => {
      cancelled = true
      off()
    })
  })

  const progress = createMemo(() =>
    props.overrideProgress !== undefined ? props.overrideProgress() : liveProgress(),
  )

  // 仅在压缩活跃且开关开启时才启动 80ms (~12.5fps) 丝滑动画帧，平时零定时器开销；若后端失联超时自动隐藏并停表！
  createEffect(() => {
    const active = props.settings.enabled && props.settings.showCompactionProgress && progress()?.active === true
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => {
      const currentNow = Date.now()
      setNow(currentNow)
      if (props.overrideProgress === undefined) {
        const updated = lastReceivedAt()
        if (updated > 0 && currentNow - updated > COMPACTION_STALE_TTL_MS) {
          setLiveProgress(undefined)
        }
      }
    }, 80)
    onCleanup(() => {
      clearInterval(timer)
    })
  })

  const visible = createMemo(
    () => props.settings.enabled && props.settings.showCompactionProgress && progress()?.active === true,
  )
  const ratio = createMemo(() => {
    const current = progress()
    return current === undefined ? 0 : comfortProgressRatio(current, now())
  })
  const phaseShift = createMemo(() => (now() / 2400) % 1)
  const cells = createMemo(() => computeBarCells(props.context.renderer.width))

  return (
    <Show when={visible() ? progress() : undefined}>
      {(current) => {
        const transition = () => formatCompactionTransition(current(), copy().progress.rawSource)
        const title = () => `${copy().progress.compacting} ${transition()}`
        const badge = () => `${current().stageIndex.toString()}/${Math.max(current().stageIndex, current().estimatedStages).toString()}`
        return (
          <RainbowBarView
            title={title()}
            badge={badge()}
            ratio={ratio()}
            cells={cells()}
            mutedColor={theme.text.muted}
            titleColor={theme.text.base}
            phaseOffset={phaseShift()}
            maxHeaderWidth={Math.max(16, (props.context.renderer.width || 32) - 2)}
          />
        )
      }}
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
  const [liveMigration, setLiveMigration] = createSignal<MigrationProgressPayload | undefined>(undefined)

  createEffect(() => {
    if (props.overrideProgress !== undefined) return
    const rpc = contextRpc(props.context.client)
    const loc = rpcLocation(props.context)
    let cancelled = false
    let eventReceived = false
    let staleTimer: ReturnType<typeof setTimeout> | undefined

    const armStaleTimer = (): void => {
      if (staleTimer !== undefined) clearTimeout(staleTimer)
      staleTimer = setTimeout(() => {
        if (!cancelled) setLiveMigration(undefined)
      }, MIGRATION_STALE_TTL_MS)
    }

    void rpc
      .migrationProgressGet({}, loc)
      .then((res) => {
        if (cancelled || eventReceived) return
        if (res.progress?.active) {
          setLiveMigration(res.progress)
          armStaleTimer()
        } else {
          setLiveMigration(undefined)
        }
      })
      .catch(() => undefined)

    const off = rpc.events.on("migrationProgress", (event) => {
      eventReceived = true
      if (event.data.active) {
        setLiveMigration(event.data)
        armStaleTimer()
      } else {
        if (staleTimer !== undefined) clearTimeout(staleTimer)
        staleTimer = undefined
        setLiveMigration(undefined)
      }
    })

    onCleanup(() => {
      cancelled = true
      if (staleTimer !== undefined) clearTimeout(staleTimer)
      off()
    })
  })

  const migration = createMemo(() =>
    props.overrideProgress !== undefined ? props.overrideProgress() : liveMigration(),
  )
  const cells = createMemo(() => computeBarCells(props.context.renderer.width))

  return (
    <Show when={props.settings.enabled && migration()?.active === true ? migration() : undefined}>
      {(current) => {
        const doneCount = () => current().migrated + current().failed
        const total = () => Math.max(1, current().total)
        const ratio = () => Math.min(1, doneCount() / total())
        const badge = () => `${doneCount().toString()}/${total().toString()}`
        return (
          <RainbowBarView
            title={copy().progress.migrating}
            badge={badge()}
            ratio={ratio()}
            cells={cells()}
            mutedColor={theme.text.muted}
            titleColor={theme.text.feedback.info.base}
            maxHeaderWidth={Math.max(16, (props.context.renderer.width || 32) - 2)}
          />
        )
      }}
    </Show>
  )
}
