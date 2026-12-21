import type { Context } from "@opencode/plugin/tui/context"
import { createSignal, For, onCleanup, Show, type Accessor } from "solid-js"

import type { resolveMessages } from "../../i18n/index.ts"
import type { CacheDropNode } from "../../shared/cache-drops.ts"

/**
 * 输入：结构节点 + 深度 + 路径 + 展开集合。
 * 输出：按 JSON 层级缩进的一行；有子节点的行可点击逐层展开。
 * 预期：默认全部收起；子节点比父节点多缩进两格。
 */
export function TreeNode(props: {
  readonly node: CacheDropNode
  readonly path: readonly string[]
  readonly depth: number
  readonly open: Accessor<ReadonlySet<string>>
  readonly toggle: (path: string) => void
  readonly onOpen: (node: CacheDropNode, path: readonly string[]) => void
  readonly theme: Context["theme"]
  readonly copy: ReturnType<typeof resolveMessages>
  readonly locale?: string | undefined
}) {
  const key = () => props.path.join("/")
  const children = () => props.node.children ?? []
  const opened = () => props.open().has(key())
  const hasChildren = () => children().length > 0
  const [hovered, setHovered] = createSignal(false)
  // 子元素（箭头/数量）按下时先置位，行处理器看到后只展开、不打开内容。
  let suppressOpen = false
  let suppressTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => {
    if (suppressTimer !== undefined) {
      clearTimeout(suppressTimer)
      suppressTimer = undefined
    }
  })
  /** 输入：无；输出：无；预期：本次点击只展开，不触发内容视图。 */
  const toggleOnly = (): void => {
    suppressOpen = true
    props.toggle(key())
    if (suppressTimer !== undefined) clearTimeout(suppressTimer)
    suppressTimer = setTimeout(() => {
      suppressTimer = undefined
      suppressOpen = false
    }, 0)
  }
  return (
    <box flexDirection="column" width="100%" flexShrink={0}>
      <box
        flexDirection="row"
        height={1}
        gap={1}
        flexShrink={0}
        paddingLeft={props.depth * 2}
        backgroundColor={hovered() ? props.theme.background.raised.high : props.theme.background.base}
        onMouseOver={() => {
          setHovered(true)
        }}
        onMouseOut={() => {
          setHovered(false)
        }}
        onMouseDown={() => {
          setHovered(false)
          if (suppressOpen) {
            suppressOpen = false
            return
          }
          if (hasChildren()) {
            props.toggle(key())
            return
          }
          props.onOpen(props.node, props.path)
        }}
      >
        <box
          height={1}
          width={1}
          flexShrink={0}
          onMouseDown={() => {
            if (!hasChildren()) return
            toggleOnly()
          }}
        >
          <text fg={props.theme.text.base} selectable={false}>
            {hasChildren() ? (opened() ? "▼" : "▶") : " "}
          </text>
        </box>
        <text
          fg={hovered() ? props.theme.text.feedback.info.base : props.theme.text.base}
          wrapMode="none"
          selectable={false}
        >
          {props.node.key}
        </text>
        <Show
          when={hasChildren()}
          fallback={
            <text fg={props.theme.text.muted} wrapMode="none" selectable={false}>
              {props.copy.drops.chars(props.node.chars.toLocaleString(props.locale))}
            </text>
          }
        >
          <box
            height={1}
            flexShrink={0}
            onMouseDown={() => {
              toggleOnly()
            }}
          >
            <text fg={props.theme.text.muted} selectable={false}>
              {`(${children().length.toString()})`}
            </text>
          </box>
        </Show>
      </box>
      <Show when={opened()}>
        {(() => {
          const nodes = () => (
            <For each={children()}>
              {(child) => (
                <TreeNode
                  node={child}
                  path={[...props.path, child.key]}
                  depth={props.depth + 1}
                  open={props.open}
                  toggle={props.toggle}
                  onOpen={props.onOpen}
                  theme={props.theme}
                  copy={props.copy}
                  locale={props.locale}
                />
              )}
            </For>
          )
          return (
            <Show when={props.depth === 1 && children().length > 10} fallback={nodes()}>
              <scrollbox height={10} width="100%" scrollY={true} flexShrink={0}>
                {nodes()}
              </scrollbox>
            </Show>
          )
        })()}
      </Show>
    </box>
  )
}
