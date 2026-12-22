/** 缓存突变左右独立对比视图：左栏上一条、右栏当前，各自带横纵滚动条与虚拟窗口。 */

import type { Context } from "@opencode/plugin/tui/context"
import type { ScrollBoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"

import { resolveMessages } from "../../i18n/index.ts"
import type { CacheDrop, CacheDropBodies } from "../../shared/cache-drops.ts"
import { displayWidth, truncateDisplay } from "../../shared/display-width.ts"
import { diffLines, type LineDiffRow } from "../../shared/line-diff.ts"
import { bindCommands } from "../keymap.ts"
import { prettyJsonLines } from "./drops-format.ts"
import { CloseButton } from "../settings/ui-kit-primitives.tsx"

const MAX_DIFF_ROWS = 4_000
const VIRTUAL_BUFFER = 4
const SCROLL_POLL_MS = 80
const GUTTER = 5
const DIALOG_WIDTH = 116

/** 输入：行号；输出：固定宽度的行号文本。 */
function lineNo(no: number | undefined): string {
  return no === undefined ? "" : no.toString().padStart(GUTTER - 1, " ")
}

/** 独立文档视图里的一行；changed 表示该行相对另一侧被删除/修改（左）或新增/修改（右）。 */
interface SideLine {
  readonly no: number
  readonly text: string
  readonly changed: boolean
}

/** 一栏独立的虚拟滚动状态；两栏各自持有偏移与原生滚动条，互不同步。 */
interface ComparePane {
  readonly setBox: (box: ScrollBoxRenderable) => void
  readonly moveBy: (delta: number) => void
  readonly jumpTo: (target: number) => void
  readonly pollScroll: () => void
  readonly windowRows: () => readonly SideLine[]
  readonly topSpacer: () => number
  readonly bottomSpacer: () => number
}

/** 占满弹窗的对比界面；优先对比完整报文，缺省时回退到断点摘录。 */
export function DropCompare(props: {
  readonly context: Context
  readonly drop: CacheDrop
  readonly bodies?: CacheDropBodies | undefined
  readonly copy: ReturnType<typeof resolveMessages>
  readonly onBack: () => void
}) {
  const theme = props.context.theme

  const viewportHeight = createMemo(() => {
    const height = props.context.renderer.height
    return Number.isFinite(height) && height > 0 ? height : 40
  })

  const leftSource = createMemo(
    () => props.bodies?.previousBody ?? props.drop.bodies?.previousBody ?? props.drop.breakPoint?.before,
  )
  const rightSource = createMemo(
    () => props.bodies?.body ?? props.drop.bodies?.body ?? props.drop.breakPoint?.after,
  )
  const rows = createMemo<readonly LineDiffRow[]>(() => {
    const left = leftSource()
    const right = rightSource()
    if (left === undefined || right === undefined) return []
    return diffLines(prettyJsonLines(left).join("\n"), prettyJsonLines(right).join("\n"))
  })
  const sideLines = createMemo(() => {
    const left: SideLine[] = []
    const right: SideLine[] = []
    for (const row of rows()) {
      if (row.left !== undefined) left.push({ no: row.left.no, text: row.left.text, changed: row.kind === "change" })
      if (row.right !== undefined) right.push({ no: row.right.no, text: row.right.text, changed: row.kind === "change" })
    }
    return { left, right }
  })
  const leftLines = createMemo(() => sideLines().left.slice(0, MAX_DIFF_ROWS))
  const rightLines = createMemo(() => sideLines().right.slice(0, MAX_DIFF_ROWS))
  const maxSideLines = createMemo(() => Math.max(sideLines().left.length, sideLines().right.length))
  // 行盒显式按最长行显示列宽给宽（CJK 双宽计 2 列），否则滚动视口不会产生横向滚动范围。
  const columnContentWidth = createMemo(() => {
    let left = 1
    let right = 1
    for (const line of leftLines()) left = Math.max(left, displayWidth(line.text))
    for (const line of rightLines()) right = Math.max(right, displayWidth(line.text))
    return { left, right }
  })
  // centered 弹窗上下各留一行，标题行与 esc 钉死一行不会被裁到终端外。
  const fixedHeight = createMemo(() => Math.max(10, Math.min(60, viewportHeight() - 2, Math.floor(viewportHeight() * 0.85))))
  const panelHeight = createMemo(() => Math.max(4, fixedHeight() - 6))
  const dialogWidth = createMemo(() => {
    const terminal = props.context.renderer.width
    const limit = Number.isFinite(terminal) && terminal > 0 ? Math.max(10, terminal - 8) : DIALOG_WIDTH - 6
    return Math.min(DIALOG_WIDTH - 6, limit)
  })
  // 每栏宽度：弹窗一半减中间竖线（1）与左右两个 gap（共 3）。
  const columnWidth = createMemo(() => Math.max(1, Math.floor((dialogWidth() - 3) / 2)))

  // ---- 虚拟滚动：每栏独立维护自己的偏移，只渲染本栏可视窗口 ± 缓冲区 ----
  const createPane = (lines: () => readonly SideLine[]): ComparePane => {
    const [offset, setOffset] = createSignal(0)
    let box: ScrollBoxRenderable | undefined
    let syncedTop = 0

    const clampOffset = (target: number): number => {
      const max = Math.max(0, lines().length - 1)
      return Math.min(max, Math.max(0, Math.floor(target)))
    }
    const syncOffset = (target: number): void => {
      const next = clampOffset(target)
      if (box !== undefined) box.scrollTop = next
      const applied = box?.scrollTop
      const actual = applied !== undefined && Number.isFinite(applied) ? Math.floor(applied) : next
      setOffset(actual)
      syncedTop = actual
    }

    createEffect(() => {
      void lines()
      syncOffset(0)
    })
    const pollScroll = (): void => {
      const current = box?.scrollTop
      if (current === undefined || !Number.isFinite(current)) return
      const top = Math.floor(current)
      if (Math.abs(top - syncedTop) >= 1) syncOffset(top)
    }

    const windowStart = createMemo(() => Math.max(0, clampOffset(offset()) - VIRTUAL_BUFFER))
    const windowEnd = createMemo(() => Math.min(lines().length, windowStart() + panelHeight() + VIRTUAL_BUFFER * 2))
    return {
      setBox: (next: ScrollBoxRenderable) => { box = next },
      moveBy: (delta: number) => { syncOffset(offset() + delta) },
      jumpTo: syncOffset,
      pollScroll,
      windowRows: createMemo(() => lines().slice(windowStart(), windowEnd())),
      topSpacer: createMemo(() => windowStart()),
      bottomSpacer: createMemo(() => lines().length - windowEnd()),
    }
  }

  const [activePane, setActivePane] = createSignal<"left" | "right">("left")
  const leftPane = createPane(leftLines)
  const rightPane = createPane(rightLines)

  // 原生滚轮滚动不经过键盘层：共用一个定时器轮询两栏 scrollTop 刷新虚拟窗口。
  createEffect(() => {
    const timer = setInterval(() => {
      leftPane.pollScroll()
      rightPane.pollScroll()
    }, SCROLL_POLL_MS)
    onCleanup(() => { clearInterval(timer) })
  })
  /** 输入：无；输出：当前键盘操作栏的状态。预期：Tab 切换后方向键只移动该栏。 */
  const activeState = (): ComparePane => (activePane() === "left" ? leftPane : rightPane)

  // Tab 两栏切换焦点（shift 未单独绑定，宿主同法）；方向键/j/k/翻页作用于当前聚焦栏自己的偏移。
  props.context.keymap.layer(() => ({
    mode: "global",
    priority: 120,
    commands: bindCommands(
      [
        ["tab", () => setActivePane((pane) => (pane === "left" ? "right" : "left"))],
        ["up", () => { activeState().moveBy(-1); }],
        ["down", () => { activeState().moveBy(1); }],
        ["k", () => { activeState().moveBy(-1); }],
        ["j", () => { activeState().moveBy(1); }],
        ["pageup", () => { activeState().moveBy(-panelHeight()); }],
        ["pagedown", () => { activeState().moveBy(panelHeight()); }],
        ["home", () => { activeState().jumpTo(0); }],
        ["end", () => { activeState().jumpTo(Number.MAX_SAFE_INTEGER); }],
      ],
      { idPrefix: "compressed-context.drops-compare", title: props.copy.drops.compareTitle },
    ),
  }))

  /** 输入：栏状态 + 侧别；输出：该栏的逐行元素。预期：每栏只渲染自己的行，行号 + 标记 + 内容在同一个横向滚动区，行宽按最长行显式声明。 */
  const Column = (input: { readonly side: "left" | "right"; readonly pane: ComparePane }) => {
    const contentWidth = createMemo(() =>
      input.side === "left" ? columnContentWidth().left : columnContentWidth().right,
    )
    const rowWidth = createMemo(() => GUTTER + 1 + contentWidth())
    /** 输入：本栏一行；输出：颜色。预期：未变绿色、变更红色。 */
    const lineColor = (line: SideLine): Context["theme"]["text"]["base"] =>
      line.changed ? theme.text.feedback.error.base : theme.text.feedback.success.base
    /** 输入：本栏一行；输出：标记。预期：左栏变更行 `-`、右栏变更行 `+`，未变行留空。 */
    const lineMarker = (line: SideLine): string => {
      if (!line.changed) return " "
      return input.side === "left" ? "-" : "+"
    }
    return (
      <scrollbox
        ref={input.pane.setBox}
        width={columnWidth()}
        height={panelHeight()}
        scrollX={true}
        scrollY={true}
        focused={activePane() === input.side}
        flexShrink={0}
        contentOptions={{ width: "auto" }}
      >
        <Show when={input.pane.topSpacer() > 0}>
          <box height={input.pane.topSpacer()} width={rowWidth()} flexShrink={0} />
        </Show>
        <For each={input.pane.windowRows()}>
          {(line) => (
            <box flexDirection="row" height={1} flexShrink={0} width={rowWidth()}>
              <text fg={theme.text.muted} width={GUTTER} flexShrink={0} selectable={false}>
                {lineNo(line.no)}
              </text>
              <text fg={lineColor(line)} width={1} flexShrink={0} selectable={false}>
                {lineMarker(line)}
              </text>
              <text fg={lineColor(line)} width={contentWidth()} flexShrink={0} wrapMode="none" selectable={false}>
                {line.text}
              </text>
            </box>
          )}
        </For>
        <Show when={input.pane.bottomSpacer() > 0}>
          <box height={input.pane.bottomSpacer()} width={rowWidth()} flexShrink={0} />
        </Show>
      </scrollbox>
    )
  }

  const headerText = createMemo(() => {
    const label = props.copy.drops.closeLabel
    const budget = Math.max(4, dialogWidth() - displayWidth(label) - 1)
    const dropPpText = (Number.isFinite(props.drop.dropPp) ? props.drop.dropPp : 0).toFixed(1)
    const full = `${props.copy.drops.compareTitle}  -${dropPpText}pp  ·  ${props.copy.drops.kind[props.drop.kind ?? "unknown"]}  ·  ${props.copy.drops.causeIcon[props.drop.cause]} ${props.copy.drops.cause[props.drop.cause]}`
    return truncateDisplay(full, budget)
  })

  return (
    <box flexDirection="column" width="100%" height={fixedHeight()} flexShrink={0} gap={1}>
      <box flexDirection="row" justifyContent="space-between" gap={1} height={1} flexShrink={0} flexWrap="no-wrap">
        <text fg={theme.text.base} wrapMode="none" flexShrink={1}>
          {headerText()}
        </text>
        <CloseButton theme={theme} label={props.copy.drops.closeLabel} onClose={props.onBack} />
      </box>

      <Show
        when={rows().length > 0}
        fallback={<text fg={theme.text.feedback.warning.base}>{props.copy.drops.fileMissing}</text>}
      >
        <box flexDirection="row" gap={1} height={1} flexShrink={0}>
          <text
            fg={activePane() === "left" ? theme.text.feedback.success.base : theme.text.muted}
            width={columnWidth()}
            flexShrink={0}
          >
            {props.copy.drops.prevColumn}
          </text>
          <text fg={theme.text.muted} width={1} flexShrink={0}>
            {"│"}
          </text>
          <text
            fg={activePane() === "right" ? theme.text.feedback.success.base : theme.text.muted}
            width={columnWidth()}
            flexShrink={0}
          >
            {props.copy.drops.curColumn}
          </text>
        </box>
        <box flexDirection="row" gap={1} height={panelHeight()} flexShrink={0}>
          <Column side="left" pane={leftPane} />
          <text fg={theme.text.muted} width={1} flexShrink={0} wrapMode="none">
            {"│\n".repeat(Math.max(1, panelHeight())).trimEnd()}
          </text>
          <Column side="right" pane={rightPane} />
        </box>
        <Show when={maxSideLines() > MAX_DIFF_ROWS}>
          <text fg={theme.text.feedback.warning.base} height={1} flexShrink={0}>
            {`${MAX_DIFF_ROWS.toString()} / ${maxSideLines().toString()}`}
          </text>
        </Show>
      </Show>
    </box>
  )
}
