/**
 * 缓存突变的完整对比视图。
 *
 * 左右两栏各自是独立的文档视图，固定在弹窗内各占一半，始终同时可见：
 * 左边上一条、右边当前。每栏都有自己的横向和纵向滚动条，可以独立上下滚、左右拖看超长行；
 * 两边各自连续显示自己的全部行号和原文，不插删除/新增占位行；未变绿色、变更红色，
 * 左栏变更行带 `-`、右栏变更行带 `+`。
 * 完整报文直接内联在记录里，随记录一起按 maxRecords LRU 淘汰。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { ScrollBoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"

import { resolveMessages } from "../../i18n/index.ts"
import type { CacheDrop, CacheDropBodies } from "../../shared/cache-drops.ts"
import { displayWidth } from "../../shared/display-width.ts"
import { diffLines, type LineDiffRow } from "../../shared/line-diff.ts"
import { prettyJsonLines } from "./drops-format.ts"

/** 对比视图最多渲染多少行；超大报文只展示前面一段，避免终端卡死。 */
const MAX_DIFF_ROWS = 4_000
/** 虚拟滚动窗口的前后缓冲行数；只渲染可视区 ± 缓冲区，其余位置用等高占位盒撑住总高。 */
const VIRTUAL_BUFFER = 4
/** 轮询单栏 scrollTop 的间隔（毫秒）：原生滚轮滚动后刷新该栏自己的虚拟窗口。 */
const SCROLL_POLL_MS = 80
/** 行号栏宽度（含末尾空格）。 */
const GUTTER = 5
/** 宿主 xlarge 弹窗的固定宽度；超过终端宽度时按终端收窄。 */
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
  readonly windowRows: () => readonly SideLine[]
  readonly topSpacer: () => number
  readonly bottomSpacer: () => number
}

/**
 * 输入：TUI 上下文 + 会话 + 记录 + 文案 + 返回回调。
 * 输出：占满弹窗的对比界面。
 * 预期：直接读记录里内联的完整报文；左右两栏各自带滚动条、同时可见；
 *       旧记录没有内联报文时退回记录里的断点摘录。
 */
export function DropCompare(props: {
  readonly context: Context
  readonly sessionID: string
  readonly drop: CacheDrop
  /** 弹窗按需读取的完整报文；缺省时回退到记录里的内联报文或断点摘录。 */
  readonly bodies?: CacheDropBodies | undefined
  readonly copy: ReturnType<typeof resolveMessages>
  readonly onBack: () => void
}) {
  const theme = props.context.theme
  const [hovered, setHovered] = createSignal(false)
  const escColor = () => (hovered() ? theme.text.feedback.error.base : theme.text.muted)

  const viewportHeight = createMemo(() => {
    const height = props.context.renderer.height
    return Number.isFinite(height) && height > 0 ? height : 40
  })

  /** 有内联报文就对比整份报文；旧记录退回记录里的摘录。 */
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
  /**
   * 输入：diff 行；输出：左右两份独立文档的行列表。
   * 预期：每侧只保留属于自己的行，保留原始行号；changed 标记该行是否被删/改（左）或增/改（右）。
   */
  const sideLines = createMemo(() => {
    const left: SideLine[] = []
    const right: SideLine[] = []
    for (const row of rows()) {
      if (row.left !== undefined) {
        left.push({ no: row.left.no, text: row.left.text, changed: row.kind === "change" })
      }
      if (row.right !== undefined) {
        right.push({ no: row.right.no, text: row.right.text, changed: row.kind === "change" })
      }
    }
    return { left, right }
  })
  /** 左右封顶后的文档行：各最多展示 MAX_DIFF_ROWS 行，避免超大报文撑爆视图。 */
  const leftLines = createMemo(() => sideLines().left.slice(0, MAX_DIFF_ROWS))
  const rightLines = createMemo(() => sideLines().right.slice(0, MAX_DIFF_ROWS))
  /** 输入：无；输出：两侧原始行数的较大值。预期：用于判断是否展示截断提示。 */
  const maxSideLines = createMemo(() => Math.max(sideLines().left.length, sideLines().right.length))
  /**
   * 两栏各自最长行的显示列宽（CJK 双宽按 2 列计）。
   * 预期：行盒必须显式给宽；不给宽会被滚动视口拉伸成等宽，`scrollWidth` 等于视口，横向就没有可滚范围。
   */
  const columnContentWidth = createMemo(() => {
    let left = 1
    let right = 1
    for (const line of leftLines()) left = Math.max(left, displayWidth(line.text))
    for (const line of rightLines()) right = Math.max(right, displayWidth(line.text))
    return { left, right }
  })
  /**
   * 弹窗固定高度：按终端高度放大，但始终比终端矮两行。
   * 预期：centered 弹窗上下各留一行，标题行（含 esc）不会被裁到终端外。
   */
  const fixedHeight = createMemo(() => Math.max(10, Math.min(60, viewportHeight() - 2, Math.floor(viewportHeight() * 0.85))))
  /**
   * 内容区高度：标题行、列头行、截断警告行和三道 gap 之外剩余的部分。
   * 预期：标题行钉死一行且 flexShrink=0，内容多时不会被 flex 压扁；esc 恒在标题行最右。
   */
  const panelHeight = createMemo(() => Math.max(4, fixedHeight() - 6))

  /** 弹窗实际可用宽度：xlarge 固定 116，终端更窄时收窄，再减左右内边距。 */
  const dialogWidth = createMemo(() => {
    const terminal = props.context.renderer.width
    const limit = Number.isFinite(terminal) && terminal > 0 ? terminal - 2 : DIALOG_WIDTH
    return Math.max(40, Math.min(DIALOG_WIDTH, limit) - 6)
  })
  /** 每栏宽度：弹窗一半减去中间竖线（1）与左右两个 gap（共 3），确保两栏总宽不溢出弹窗。 */
  const columnWidth = createMemo(() => Math.max(20, Math.floor((dialogWidth() - 3) / 2)))

  // ---- 虚拟滚动：每栏独立维护自己的偏移，只渲染本栏可视窗口 ± 缓冲区 ----
  /**
   * 输入：本栏的行列表。
   * 输出：该栏独立的虚拟滚动状态与操作方法。
   * 预期：只读写本栏的 offset/scrollTop，窗口大小按本栏行数与可视高度计算。
   */
  const createPane = (lines: () => readonly SideLine[]): ComparePane => {
    const [offset, setOffset] = createSignal(0)
    let box: ScrollBoxRenderable | undefined
    /** 本栏上一次同步到的实际 scrollTop；轮询用它判断滚轮或滚动条是否移动了本栏。 */
    let syncedTop = 0

    /** 输入：目标偏移；输出：夹紧到 [0, 本栏行数-1] 的偏移。预期：空列表时恒 0。 */
    const clampOffset = (target: number): number => {
      const max = Math.max(0, lines().length - 1)
      return Math.min(max, Math.max(0, Math.floor(target)))
    }
    /** 输入：目标偏移；输出：无。预期：写回本栏原生 scrollTop，并用原生夹紧后的实际值校正虚拟窗口。 */
    const syncOffset = (target: number): void => {
      const next = clampOffset(target)
      if (box !== undefined) box.scrollTop = next
      const applied = box?.scrollTop
      const actual = applied !== undefined && Number.isFinite(applied) ? Math.floor(applied) : next
      setOffset(actual)
      syncedTop = actual
    }
    /** 输入：行数增量；输出：无。预期：只移动本栏，Tab 切换的栏决定键盘作用对象。 */
    const moveBy = (delta: number): void => {
      syncOffset(offset() + delta)
    }
    /** 输入：目标行号；输出：无。预期：Home/End 只跳转本栏。 */
    const jumpTo = (target: number): void => {
      syncOffset(target)
    }

    // 当前报文换了就回顶：本栏行数组变化时偏移与原生滚动一起归零。
    createEffect(() => {
      void lines()
      syncOffset(0)
    })
    // 原生滚轮滚动不经过键盘层：轮询本栏 scrollTop，刷新本栏自己的虚拟窗口。
    createEffect(() => {
      const timer = setInterval(() => {
        const current = box?.scrollTop
        if (current === undefined || !Number.isFinite(current)) return
        const top = Math.floor(current)
        if (Math.abs(top - syncedTop) >= 1) syncOffset(top)
      }, SCROLL_POLL_MS)
      onCleanup(() => {
        clearInterval(timer)
      })
    })

    const windowStart = createMemo(() => Math.max(0, clampOffset(offset()) - VIRTUAL_BUFFER))
    const windowEnd = createMemo(() => Math.min(lines().length, windowStart() + panelHeight() + VIRTUAL_BUFFER * 2))
    return {
      setBox: (next: ScrollBoxRenderable) => {
        box = next
      },
      moveBy,
      jumpTo,
      windowRows: createMemo(() => lines().slice(windowStart(), windowEnd())),
      topSpacer: createMemo(() => windowStart()),
      bottomSpacer: createMemo(() => lines().length - windowEnd()),
    }
  }

  const [activePane, setActivePane] = createSignal<"left" | "right">("left")
  const leftPane = createPane(leftLines)
  const rightPane = createPane(rightLines)
  /** 输入：无；输出：当前键盘操作栏的状态。预期：Tab 切换后方向键只移动该栏。 */
  const activeState = (): ComparePane => (activePane() === "left" ? leftPane : rightPane)

  // Tab 两栏切换焦点（shift 未单独绑定，宿主同法）；方向键/j/k/翻页作用于当前聚焦栏自己的偏移。
  props.context.keymap.layer(() => ({
    mode: "global",
    priority: 120,
    commands: [
      {
        id: "compressed-context.drops-compare.tab",
        title: props.copy.drops.compareTitle,
        bind: "tab",
        run() {
          setActivePane((pane) => (pane === "left" ? "right" : "left"))
        },
      },
      {
        id: "compressed-context.drops-compare.up",
        title: props.copy.drops.compareTitle,
        bind: "up",
        run() {
          activeState().moveBy(-1)
        },
      },
      {
        id: "compressed-context.drops-compare.down",
        title: props.copy.drops.compareTitle,
        bind: "down",
        run() {
          activeState().moveBy(1)
        },
      },
      {
        id: "compressed-context.drops-compare.k",
        title: props.copy.drops.compareTitle,
        bind: "k",
        run() {
          activeState().moveBy(-1)
        },
      },
      {
        id: "compressed-context.drops-compare.j",
        title: props.copy.drops.compareTitle,
        bind: "j",
        run() {
          activeState().moveBy(1)
        },
      },
      {
        id: "compressed-context.drops-compare.pageup",
        title: props.copy.drops.compareTitle,
        bind: "pageup",
        run() {
          activeState().moveBy(-panelHeight())
        },
      },
      {
        id: "compressed-context.drops-compare.pagedown",
        title: props.copy.drops.compareTitle,
        bind: "pagedown",
        run() {
          activeState().moveBy(panelHeight())
        },
      },
      {
        id: "compressed-context.drops-compare.home",
        title: props.copy.drops.compareTitle,
        bind: "home",
        run() {
          activeState().jumpTo(0)
        },
      },
      {
        id: "compressed-context.drops-compare.end",
        title: props.copy.drops.compareTitle,
        bind: "end",
        run() {
          activeState().jumpTo(Number.MAX_SAFE_INTEGER)
        },
      },
    ],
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

  return (
    <box flexDirection="column" width="100%" height={fixedHeight()} flexShrink={0} gap={1}>
      <box flexDirection="row" justifyContent="space-between" gap={1} height={1} flexShrink={0} flexWrap="no-wrap">
        <text fg={theme.text.base} wrapMode="none">
          {`${props.copy.drops.compareTitle}  -${props.drop.dropPp.toFixed(1)}pp  ·  ${props.copy.drops.kind[props.drop.kind ?? "unknown"]}  ·  ${props.copy.drops.causeIcon[props.drop.cause]} ${props.copy.drops.cause[props.drop.cause]}`}
        </text>
        <text
          fg={escColor()}
          flexShrink={0}
          wrapMode="none"
          onMouseOver={() => {
            setHovered(true)
          }}
          onMouseOut={() => {
            setHovered(false)
          }}
          onMouseUp={props.onBack}
        >
          {props.copy.drops.closeLabel}
        </text>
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
