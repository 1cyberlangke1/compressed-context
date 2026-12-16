/**
 * 缓存突变的完整对比视图。
 *
 * 左右两栏各自是独立的滚动容器，固定在弹窗内各占一半，始终同时可见：
 * 左边上一条、右边当前。每栏都有自己的横向和纵向滚动条，可以左右拖看超长行；
 * 行号跟在行首，相同绿色、不同红色，变化行带 `-`/`+`。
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
/** 轮询两栏 scrollTop 的间隔（毫秒）：原生滚轮滚动后同步虚拟窗口偏移。 */
const SCROLL_POLL_MS = 80
/** 行号栏宽度（含末尾空格）。 */
const GUTTER = 5
/** 宿主 xlarge 弹窗的固定宽度；超过终端宽度时按终端收窄。 */
const DIALOG_WIDTH = 116

/** 输入：行号；输出：固定宽度的行号文本。 */
function lineNo(no: number | undefined): string {
  return no === undefined ? "" : no.toString().padStart(GUTTER - 1, " ")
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
  const visibleRows = createMemo(() => rows().slice(0, MAX_DIFF_ROWS))
  /**
   * 两栏各自最长行的显示列宽（CJK 双宽按 2 列计）。
   * 预期：行盒必须显式给宽；不给宽会被滚动视口拉伸成等宽，`scrollWidth` 等于视口，横向就没有可滚范围。
   */
  const columnContentWidth = createMemo(() => {
    let left = 1
    let right = 1
    for (const row of visibleRows()) {
      if (row.left !== undefined) left = Math.max(left, displayWidth(row.left.text))
      if (row.right !== undefined) right = Math.max(right, displayWidth(row.right.text))
    }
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

  /** 输入：行；输出：该行颜色。预期：相同绿色、不同红色。 */
  const rowColor = (row: LineDiffRow): Context["theme"]["text"]["base"] =>
    row.kind === "same" ? theme.text.feedback.success.base : theme.text.feedback.error.base

  /** 输入：行；输出：左/右标记。预期：变化行用 `-`/`+`，相同行留空。 */
  const marker = (row: LineDiffRow, side: "left" | "right"): string => {
    if (row.kind === "same") return " "
    if (side === "left") return row.left === undefined ? " " : "-"
    return row.right === undefined ? " " : "+"
  }

  // ---- 虚拟滚动：两栏共享行偏移，只把可视窗口 ± 缓冲区的行真正渲染出来 ----
  const [activePane, setActivePane] = createSignal<"left" | "right">("left")
  const [offset, setOffset] = createSignal(0)
  let leftBox: ScrollBoxRenderable | undefined
  let rightBox: ScrollBoxRenderable | undefined
  /** 上一次两栏同步到的实际 scrollTop；轮询用它判断当前是哪一栏被滚轮或滚动条移动了。 */
  let syncedTop = 0

  /** 输入：目标偏移；输出：夹紧到 [0, 总行-1] 的偏移。预期：空列表时恒 0。 */
  const clampOffset = (target: number): number => {
    const max = Math.max(0, visibleRows().length - 1)
    return Math.min(max, Math.max(0, Math.floor(target)))
  }
  /**
   * 输入：目标偏移；输出：无。
   * 预期：把偏移写回两栏原生 scrollTop，再用原生夹紧后的实际值校正共享偏移和 syncedTop；
   *       两栏必须同时写，只写一栏会让另一栏停在旧位置、虚拟窗口重排后落入空白占位区。
   */
  const syncOffset = (target: number): void => {
    const next = clampOffset(target)
    if (leftBox !== undefined) leftBox.scrollTop = next
    if (rightBox !== undefined) rightBox.scrollTop = next
    const applied = leftBox?.scrollTop ?? rightBox?.scrollTop
    const actual = applied !== undefined && Number.isFinite(applied) ? Math.floor(applied) : next
    setOffset(actual)
    syncedTop = actual
  }
  /** 输入：行数增量；输出：无。预期：移动共享偏移并同步两栏，Tab 切换的栏决定键盘作用对象。 */
  const moveBy = (delta: number): void => {
    syncOffset(offset() + delta)
  }
  /** 输入：目标行号；输出：无。预期：Home/End 跳转用，同样同步两栏。 */
  const jumpTo = (target: number): void => {
    syncOffset(target)
  }

  // 当前报文换了就回顶：left/right 来源变化时偏移与原生滚动一起归零。
  createEffect(() => {
    void leftSource()
    void rightSource()
    syncOffset(0)
  })
  // 原生滚轮滚动不经过键盘层：轮询两栏 scrollTop，认出偏离同步位置的那一栏，再把两栏一起移到新位置。
  createEffect(() => {
    const timer = setInterval(() => {
      const left = leftBox?.scrollTop
      const right = rightBox?.scrollTop
      if (left === undefined || right === undefined) return
      if (left === right) {
        if (Math.abs(left - syncedTop) >= 1) syncOffset(left)
        return
      }
      const target = Math.abs(left - syncedTop) >= Math.abs(right - syncedTop) ? left : right
      syncOffset(target)
    }, SCROLL_POLL_MS)
    onCleanup(() => {
      clearInterval(timer)
    })
  })

  // Tab 两栏切换焦点（shift 未单独绑定，宿主同法）；方向键/j/k/翻页作用于当前栏的共享偏移。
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
          moveBy(-1)
        },
      },
      {
        id: "compressed-context.drops-compare.down",
        title: props.copy.drops.compareTitle,
        bind: "down",
        run() {
          moveBy(1)
        },
      },
      {
        id: "compressed-context.drops-compare.k",
        title: props.copy.drops.compareTitle,
        bind: "k",
        run() {
          moveBy(-1)
        },
      },
      {
        id: "compressed-context.drops-compare.j",
        title: props.copy.drops.compareTitle,
        bind: "j",
        run() {
          moveBy(1)
        },
      },
      {
        id: "compressed-context.drops-compare.pageup",
        title: props.copy.drops.compareTitle,
        bind: "pageup",
        run() {
          moveBy(-panelHeight())
        },
      },
      {
        id: "compressed-context.drops-compare.pagedown",
        title: props.copy.drops.compareTitle,
        bind: "pagedown",
        run() {
          moveBy(panelHeight())
        },
      },
      {
        id: "compressed-context.drops-compare.home",
        title: props.copy.drops.compareTitle,
        bind: "home",
        run() {
          jumpTo(0)
        },
      },
      {
        id: "compressed-context.drops-compare.end",
        title: props.copy.drops.compareTitle,
        bind: "end",
        run() {
          jumpTo(Number.MAX_SAFE_INTEGER)
        },
      },
    ],
  }))

  /** 虚拟窗口起点：偏移往前留 VIRTUAL_BUFFER 行缓冲，再夹紧到开头。 */
  const windowStart = createMemo(() => Math.max(0, clampOffset(offset()) - VIRTUAL_BUFFER))
  /** 虚拟窗口终点（开区间）：起点 + 可视高度 + 两侧缓冲，封顶总行数。 */
  const windowEnd = createMemo(() =>
    Math.min(visibleRows().length, windowStart() + panelHeight() + VIRTUAL_BUFFER * 2),
  )
  /** 真正渲染的行切片；其余行靠上下占位盒等高撑住，scrollTop 与行号仍一一对应。 */
  const windowRows = createMemo(() => visibleRows().slice(windowStart(), windowEnd()))
  const topSpacer = createMemo(() => windowStart())
  const bottomSpacer = createMemo(() => visibleRows().length - windowEnd())

  /** 输入：栏；输出：该栏的逐行元素。预期：行号 + 标记 + 内容都在同一个横向滚动区里，行宽按最长行显式声明。 */
  const Column = (input: { readonly side: "left" | "right" }) => {
    const contentWidth = createMemo(() =>
      input.side === "left" ? columnContentWidth().left : columnContentWidth().right,
    )
    const rowWidth = createMemo(() => GUTTER + 1 + contentWidth())
    return (
      <scrollbox
        ref={(box: ScrollBoxRenderable) => {
          if (input.side === "left") leftBox = box
          else rightBox = box
        }}
        width={columnWidth()}
        height={panelHeight()}
        scrollX={true}
        scrollY={true}
        focused={activePane() === input.side}
        flexShrink={0}
        contentOptions={{ width: "auto" }}
      >
        <Show when={topSpacer() > 0}>
          <box height={topSpacer()} width={rowWidth()} flexShrink={0} />
        </Show>
        <For each={windowRows()}>
          {(row) => (
            <box flexDirection="row" height={1} flexShrink={0} width={rowWidth()}>
              <text fg={theme.text.muted} width={GUTTER} flexShrink={0} selectable={false}>
                {lineNo(input.side === "left" ? row.left?.no : row.right?.no)}
              </text>
              <text fg={rowColor(row)} width={1} flexShrink={0} selectable={false}>
                {marker(row, input.side)}
              </text>
              <text fg={rowColor(row)} width={contentWidth()} flexShrink={0} wrapMode="none" selectable={false}>
                {input.side === "left" ? (row.left?.text ?? "") : (row.right?.text ?? "")}
              </text>
            </box>
          )}
        </For>
        <Show when={bottomSpacer() > 0}>
          <box height={bottomSpacer()} width={rowWidth()} flexShrink={0} />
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
          <Column side="left" />
          <text fg={theme.text.muted} width={1} flexShrink={0} wrapMode="none">
            {"│\n".repeat(Math.max(1, panelHeight())).trimEnd()}
          </text>
          <Column side="right" />
        </box>
        <Show when={rows().length > MAX_DIFF_ROWS}>
          <text fg={theme.text.feedback.warning.base} height={1} flexShrink={0}>
            {`${MAX_DIFF_ROWS.toString()} / ${rows().length.toString()}`}
          </text>
        </Show>
      </Show>
    </box>
  )
}
