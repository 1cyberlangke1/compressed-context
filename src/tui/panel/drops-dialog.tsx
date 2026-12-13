import type { Context } from "@opencode/plugin/tui/context"
import type { ScrollBoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"

import { resolveMessages } from "../../i18n/index.ts"
import type { CacheDropBodies, CacheDropNode } from "../../shared/cache-drops.ts"
import { localeArgument, type Settings } from "../../shared/settings.ts"
import { DropCompare } from "./drops-compare.tsx"
import { usePanelData } from "./data-scoped.ts"
import { DropDetail } from "./drops-detail.tsx"
import { segmentLabel, timeLabel } from "./drops-format.ts"
import { NodeTextDialog } from "./drops-node-dialog.tsx"

export { NodeTextDialog } from "./drops-node-dialog.tsx"

/** 列表默认可见行数上限；终端更高也不会把详情挤没。 */
const MAX_LIST_ROWS = 6
/** 列表最少行数；终端很矮时也保证能点两条。 */
const MIN_LIST_ROWS = 3
/** 火花线封顶：窄终端只留最近 N 条画火花，宽终端也封顶避免长行溢出。 */
const MAX_SPARK_CHARS = 96
const MIN_SPARK_CHARS = 8

/** 输入：跌幅（百分点）；输出：火花线字符。预期：跌幅越大越实心。 */
function barGlyph(dropPp: number): string {
  const glyphs = "▁▂▃▄▅▆▇█"
  const ratio = Math.min(1, Math.max(0, dropPp / 100))
  return glyphs[Math.min(glyphs.length - 1, Math.floor(ratio * glyphs.length))] ?? "▁"
}

/** 输入：跌幅 + 主题；输出：主题色 token。预期：≥30pp 用错误色，其余用警告色。 */
function barColor(dropPp: number, theme: Context["theme"]): Context["theme"]["text"]["base"] {
  return dropPp >= 30 ? theme.text.feedback.error.base : theme.text.feedback.warning.base
}

/**
 * 输入：TUI 上下文 + 会话 + 设置 + 可选初始选中记录。
 * 输出：占满弹窗宽度的「缓存突变记录」阅读界面：概览、列表、差异详情。
 * 预期：点列表行切换记录；esc 或右上角 esc 关闭；没有记录时只显示空态。
 */
export function DropsDialog(props: {
  readonly context: Context
  readonly sessionID: string
  readonly settings: Settings
  readonly initial?: string
}) {
  const theme = props.context.theme
  const copy = createMemo(() => resolveMessages(localeArgument(props.settings.locale)))
  const data = usePanelData({
    context: props.context,
    sessionID: props.sessionID,
    settings: () => props.settings,
    scope: "drops",
  })

  const [selected, setSelected] = createSignal<string | undefined>(props.initial)
  const [bodies, setBodies] = createSignal<CacheDropBodies>()
  const [hovered, setHovered] = createSignal(false)
  const [comparing, setComparing] = createSignal(false)
  const [nodeView, setNodeView] = createSignal<{
    readonly node: CacheDropNode
    readonly path: readonly string[]
    readonly body: string | undefined
  }>()

  // 对比页和节点内容是同一个弹窗里的下一层：esc 先退回上一层，最外层才交给宿主关闭。
  props.context.keymap.layer(() => ({
    mode: "global",
    enabled: nodeView() !== undefined || comparing(),
    priority: 100,
    commands: [
      {
        id: "compressed-context.drops.back",
        title: nodeView() !== undefined ? copy().drops.nodeTitle : copy().drops.compareTitle,
        bind: "escape",
        run() {
          if (nodeView() !== undefined) {
            setNodeView(undefined)
            return
          }
          setComparing(false)
        },
      },
    ],
  }))

  /** 最新在上；点击行只改选中，不关弹窗。 */
  const drops = createMemo(() => data.drops().toReversed())
  const active = createMemo(() => {
    const list = drops()
    if (list.length === 0) return undefined
    return list.find((drop) => drop.messageID === selected()) ?? list[0]
  })

  let listBox: ScrollBoxRenderable | undefined

  /**
   * 输入：方向步数（正向下）。
   * 输出：无。
   * 预期：按当前选中位置夹紧移动，不越界也不绕圈；列表为空时无操作。
   */
  const moveSelection = (delta: number): void => {
    const list = drops()
    if (list.length === 0) return
    const currentId = active()?.messageID
    const index = Math.max(
      0,
      list.findIndex((drop) => drop.messageID === currentId),
    )
    const next = Math.min(list.length - 1, Math.max(0, index + delta))
    const target = list[next]
    if (target !== undefined) setSelected(target.messageID)
  }

  // 键盘移动选中时把选中行滚进列表可视区；鼠标点击选中同样生效（行已可见时是无操作滚动）。
  createEffect(() => {
    const id = active()?.messageID
    if (id === undefined) return
    try {
      listBox?.scrollChildIntoView(`drops-row-${id}`)
    } catch {
      // 行不在列表里（数据刚刷新）时忽略，下次渲染会补上。
    }
  })

  // 键盘导航层：↑/↓ 与 j/k 移动选中，Enter 打开完整对比；子视图打开时本层停用，esc 交回上一层处理。
  props.context.keymap.layer(() => ({
    mode: "global",
    enabled: nodeView() === undefined && !comparing(),
    priority: 90,
    commands: [
      {
        id: "compressed-context.drops.up",
        title: copy().drops.panelTitle,
        bind: "up",
        run() {
          moveSelection(-1)
        },
      },
      {
        id: "compressed-context.drops.down",
        title: copy().drops.panelTitle,
        bind: "down",
        run() {
          moveSelection(1)
        },
      },
      {
        id: "compressed-context.drops.k",
        title: copy().drops.panelTitle,
        bind: "k",
        run() {
          moveSelection(-1)
        },
      },
      {
        id: "compressed-context.drops.j",
        title: copy().drops.panelTitle,
        bind: "j",
        run() {
          moveSelection(1)
        },
      },
      {
        id: "compressed-context.drops.open",
        title: copy().drops.openCompare,
        bind: "enter",
        run() {
          if (active() !== undefined) setComparing(true)
        },
      },
    ],
  }))

  /** 火花线按终端宽度封顶：至少 MIN_SPARK_CHARS、至多 MAX_SPARK_CHARS；宽度缺失时用封顶值。 */
  const sparkLimit = createMemo(() => {
    const width = props.context.renderer.width
    if (!Number.isFinite(width) || width <= 0) return MAX_SPARK_CHARS
    return Math.max(MIN_SPARK_CHARS, Math.min(MAX_SPARK_CHARS, Math.floor(width) - 24))
  })
  /** 参与画火花的记录：最旧在左、最新在右；超限时只保留最近 sparkLimit 条。 */
  const sparkDrops = createMemo(() => [...drops()].reverse().slice(-sparkLimit()))

  // 侧栏只下发元数据；完整报文在选中记录变化时单条读取，避免打开 TUI 时搬运全部大对象。
  createEffect(() => {
    const messageID = active()?.messageID
    setBodies(undefined)
    if (messageID === undefined) return
    let cancelled = false
    void data.loadDropBodies(messageID).then((loaded) => {
      if (!cancelled) setBodies(loaded)
    })
    onCleanup(() => {
      cancelled = true
    })
  })
  const listHeight = createMemo(() =>
    Math.max(MIN_LIST_ROWS, Math.min(MAX_LIST_ROWS, Math.floor(props.context.renderer.height / 8))),
  )
  /** 详情区吃掉剩余高度；给标题、火花线、列表和底部提示留出固定行数。 */
  const detailHeight = createMemo(() =>
    Math.max(6, Math.min(30, props.context.renderer.height - listHeight() - 14)),
  )
  const escColor = () =>
    hovered() ? theme.text.feedback.error.base : theme.text.muted

  return (
    <box paddingLeft={3} paddingRight={3} paddingBottom={1} gap={1} width="100%">
      <Show when={nodeView()}>
        {(view) => (
          <NodeTextDialog
            context={props.context}
            copy={copy()}
            node={view().node}
            path={view().path}
            body={view().body}
            onBack={() => {
              setNodeView(undefined)
            }}
          />
        )}
      </Show>
      <Show when={nodeView() === undefined && comparing()}>
        <Show
          when={active()}
          fallback={<text fg={theme.text.muted}>{copy().drops.empty}</text>}
        >
          {(drop) => (
            <DropCompare
              context={props.context}
              sessionID={props.sessionID}
              drop={drop()}
              bodies={bodies()}
              copy={copy()}
              onBack={() => {
                setComparing(false)
              }}
            />
          )}
        </Show>
      </Show>
      <Show when={nodeView() === undefined && !comparing()}>
      <box flexDirection="row" justifyContent="space-between" gap={1}>
        <box flexDirection="row" gap={1}>
          <text fg={theme.text.base} wrapMode="word">
            <b>{copy().drops.panelTitle}</b>
          </text>
          <text fg={theme.text.muted}>{`(${drops().length.toString()})`}</text>
        </box>
        <text
          fg={escColor()}
          flexShrink={0}
          onMouseOver={() => {
            setHovered(true)
          }}
          onMouseOut={() => {
            setHovered(false)
          }}
          onMouseUp={() => {
            props.context.ui.dialog.clear()
          }}
        >
          {copy().drops.closeLabel}
        </text>
      </box>

      <Show
        when={drops().length > 0}
        fallback={
          <box flexDirection="column" gap={1}>
            <text fg={theme.text.muted}>{copy().drops.empty}</text>
            <text fg={theme.text.muted}>{copy().drops.footer}</text>
          </box>
        }
      >
        <box flexDirection="row" height={1}>
          <For each={sparkDrops()}>
            {(drop) => <text fg={barColor(drop.dropPp, theme)}>{barGlyph(drop.dropPp)}</text>}
          </For>
          <text fg={theme.text.muted}>{`  ${copy().drops.spark}`}</text>
        </box>

        <scrollbox
          ref={(box: ScrollBoxRenderable) => {
            listBox = box
          }}
          height={listHeight()}
          scrollY={true}
          width="100%"
          flexShrink={0}
        >
          <For each={drops()}>
            {(drop) => {
              const isActive = () => active()?.messageID === drop.messageID
              const select = (): void => {
                setSelected(drop.messageID)
              }
              return (
                <box
                  id={`drops-row-${drop.messageID}`}
                  flexDirection="row"
                  height={1}
                  gap={1}
                  backgroundColor={isActive() ? theme.background.raised.high : theme.background.base}
                  onMouseDown={select}
                >
                  <text
                    fg={isActive() ? theme.text.feedback.success.base : theme.text.muted}
                    selectable={false}
                    onMouseDown={select}
                  >
                    {isActive() ? "▶" : " "}
                  </text>
                  <text fg={theme.text.muted} selectable={false} onMouseDown={select}>
                    {timeLabel(drop.at)}
                  </text>
                  <text fg={barColor(drop.dropPp, theme)} selectable={false} onMouseDown={select}>
                    {`-${drop.dropPp.toFixed(1)}pp`}
                  </text>
                  <text fg={theme.text.muted} selectable={false} onMouseDown={select}>
                    {copy().drops.kind[drop.kind ?? "unknown"]}
                  </text>
                  <text fg={theme.text.muted} selectable={false} onMouseDown={select}>
                    {copy().drops.causeIcon[drop.cause]}
                  </text>
                  <text fg={theme.text.base} flexGrow={1} wrapMode="none" selectable={false} onMouseDown={select}>
                    {segmentLabel(drop.breakPoint)}
                  </text>
                </box>
              )
            }}
          </For>
        </scrollbox>

        <Show when={active()}>
          {(drop) => (
            <scrollbox height={detailHeight()} scrollY={true} width="100%" flexShrink={0}>
              <DropDetail
                context={props.context}
                sessionID={props.sessionID}
                theme={theme}
                copy={copy()}
                drop={drop()}
                onOpenCompare={() => {
                  setComparing(true)
                }}
                onOpenNode={(node, path) => {
                  setNodeView({ node, path, body: bodies()?.body ?? drop().bodies?.body })
                }}
              />
            </scrollbox>
          )}
        </Show>

        <text fg={theme.text.muted}>{copy().drops.footer}</text>
      </Show>
      </Show>
    </box>
  )
}
