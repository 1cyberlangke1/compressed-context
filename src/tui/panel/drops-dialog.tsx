import type { Context } from "@opencode/plugin/tui/context"
import type { ScrollBoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"

import { resolveMessages } from "../../i18n/index.ts"
import type { CacheDropBodies, CacheDropNode } from "../../shared/cache-drops.ts"
import { localeArgument, type Settings } from "../../shared/settings.ts"
import { bindCommands } from "../keymap.ts"
import { DropCompare } from "./drops-compare.tsx"
import { usePanelData } from "./data-scoped.ts"
import { DropDetail } from "./drops-detail.tsx"
import { segmentLabel, timeLabel } from "./drops-format.ts"
import { NodeTextDialog } from "./drops-node-dialog.tsx"
import { CloseButton } from "../settings/ui-kit-primitives.tsx"

export { NodeTextDialog } from "./drops-node-dialog.tsx"

const MAX_LIST_ROWS = 6
const MIN_LIST_ROWS = 3
const MAX_SPARK_CHARS = 96
const MIN_SPARK_CHARS = 8

function barGlyph(dropPp: number): string {
  const glyphs = "▁▂▃▄▅▆▇█"
  const ratio = Math.min(1, Math.max(0, dropPp / 100))
  return glyphs[Math.min(glyphs.length - 1, Math.floor(ratio * glyphs.length))] ?? "▁"
}

function barColor(dropPp: number, theme: Context["theme"]): Context["theme"]["text"]["base"] {
  return dropPp >= 30 ? theme.text.feedback.error.base : theme.text.feedback.warning.base
}

/** 占满弹窗宽度的「缓存突变记录」阅读界面：概览、列表、差异详情。 */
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
  const [comparing, setComparing] = createSignal(false)
  const [treeOpen, setTreeOpen] = createSignal(false)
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
  let detailBox: ScrollBoxRenderable | undefined
  let treeScrollTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => {
    if (treeScrollTimer !== undefined) {
      clearTimeout(treeScrollTimer)
      treeScrollTimer = undefined
    }
  })

  const moveSelection = (delta: number): void => {
    const list = drops()
    if (list.length === 0) return
    const currentId = active()?.messageID
    const index = Math.max(0, list.findIndex((drop) => drop.messageID === currentId))
    const target = list[Math.min(list.length - 1, Math.max(0, index + delta))]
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
    commands: bindCommands(
      [
        ["up", () => { moveSelection(-1); }],
        ["down", () => { moveSelection(1); }],
        ["k", () => { moveSelection(-1); }],
        ["j", () => { moveSelection(1); }],
        [
          "s",
          () => {
            const next = !treeOpen()
            setTreeOpen(next)
            if (next) {
              if (treeScrollTimer !== undefined) clearTimeout(treeScrollTimer)
              treeScrollTimer = setTimeout(() => {
                treeScrollTimer = undefined
                try {
                  if (detailBox !== undefined) detailBox.scrollTop = detailBox.scrollHeight
                } catch {
                  // Ignore if dialog closed before scroll tick.
                }
              }, 50)
            }
          },
          { id: "compressed-context.drops.structure", title: copy().drops.structure },
        ],
        [
          "enter",
          () => {
            if (active() !== undefined) setComparing(true)
          },
          { id: "compressed-context.drops.open", title: copy().drops.openCompare },
        ],
      ],
      { idPrefix: "compressed-context.drops", title: copy().drops.panelTitle },
    ),
  }))

  /** 火花线按终端宽度封顶：至少 MIN_SPARK_CHARS、至多 MAX_SPARK_CHARS；宽度缺失时用封顶值。 */
  const sparkLimit = createMemo(() => {
    const width = props.context.renderer.width
    if (!Number.isFinite(width) || width <= 0) return MAX_SPARK_CHARS
    return Math.max(MIN_SPARK_CHARS, Math.min(MAX_SPARK_CHARS, Math.floor(width) - 24))
  })
  /** 参与画火花的记录：最旧在左、最新在右；超限时只保留最近 sparkLimit 条。 */
  const sparkDrops = createMemo(() => data.drops().slice(-sparkLimit()))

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
  const safeHeight = () => {
    const raw = props.context.renderer.height
    return Number.isFinite(raw) && raw > 0 ? raw : 40
  }
  const listHeight = createMemo(() =>
    Math.max(MIN_LIST_ROWS, Math.min(MAX_LIST_ROWS, Math.floor(safeHeight() / 8))),
  )
  /** 详情区吃掉剩余高度；给标题、火花线、列表和底部提示留出固定行数。 */
  const detailHeight = createMemo(() =>
    Math.max(6, Math.min(30, safeHeight() - listHeight() - 14)),
  )

  return (
    <box paddingLeft={3} paddingRight={3} paddingBottom={1} gap={1} width="100%">
      <Show when={nodeView()}>
        {(view) => (
          <NodeTextDialog
            context={props.context}
            copy={copy()}
            locale={localeArgument(props.settings.locale)}
            node={view().node}
            path={view().path}
            body={bodies()?.body ?? active()?.bodies?.body}
            onBack={() => { setNodeView(undefined) }}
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
              drop={drop()}
              bodies={bodies()}
              copy={copy()}
              onBack={() => { setComparing(false) }}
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
        <CloseButton
          theme={theme}
          label={copy().drops.closeLabel}
          onClose={() => { props.context.ui.dialog.clear() }}
        />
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
          ref={(box: ScrollBoxRenderable) => { listBox = box }}
          height={listHeight()}
          scrollY={true}
          width="100%"
          flexShrink={0}
        >
          <For each={drops()}>
            {(drop) => {
              const isActive = () => active()?.messageID === drop.messageID
              const select = (): void => { setSelected(drop.messageID) }
              return (
                <box
                  id={`drops-row-${drop.messageID}`}
                  flexDirection="row"
                  height={1}
                  gap={1}
                  backgroundColor={isActive() ? theme.background.raised.high : theme.background.base}
                  onMouseDown={select}
                >
                  <text fg={isActive() ? theme.text.feedback.success.base : theme.text.muted} selectable={false} onMouseDown={select}>
                    {isActive() ? "▶" : " "}
                  </text>
                  <text fg={theme.text.muted} selectable={false} onMouseDown={select}>{timeLabel(drop.at)}</text>
                  <text fg={barColor(drop.dropPp, theme)} selectable={false} onMouseDown={select}>{`-${(Number.isFinite(drop.dropPp) ? drop.dropPp : 0).toFixed(1)}pp`}</text>
                  <text fg={theme.text.muted} selectable={false} onMouseDown={select}>{copy().drops.kind[drop.kind ?? "unknown"]}</text>
                  <text fg={theme.text.muted} selectable={false} onMouseDown={select}>{copy().drops.causeIcon[drop.cause]}</text>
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
            <scrollbox
              ref={(box: ScrollBoxRenderable) => { detailBox = box }}
              height={detailHeight()}
              scrollY={true}
              width="100%"
              flexShrink={0}
            >
              <DropDetail
                theme={theme}
                copy={copy()}
                locale={localeArgument(props.settings.locale)}
                drop={drop()}
                treeOpen={treeOpen}
                onToggleTree={() => { setTreeOpen(!treeOpen()) }}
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
