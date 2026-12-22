import type { Context } from "@opencode/plugin/tui/context"
import { createMemo, createSignal, For, Show } from "solid-js"

import type { resolveMessages } from "../../i18n/index.ts"
import { formatHitRate } from "../../shared/cache.ts"
import type { CacheDrop, CacheDropNode } from "../../shared/cache-drops.ts"
import { formatTokens } from "../../shared/format.ts"
import { groupOutline, segmentLabel, splitExcerpt } from "./drops-format.ts"
import { TreeNode } from "./drops-tree.tsx"

/** 输入：符号 + 正文 + 颜色；输出：`-`/`+` 行，正文按词换行。预期：差异段完整显示。 */
function DiffLine(props: {
  readonly sign: string
  readonly text: string
  readonly color: Context["theme"]["text"]["base"]
}) {
  return (
    <box flexDirection="row" gap={1} width="100%">
      <text fg={props.color} width={1} flexShrink={0}>
        {props.sign}
      </text>
      <text fg={props.color} flexGrow={1} wrapMode="word">
        {props.text}
      </text>
    </box>
  )
}

/**
 * 输入：单条记录 + 文案。
 * 输出：命中率对比、断点两侧差异、请求结构、断点段原文。
 * 预期：只展示实测事实；没有断点时明确说明没有可对照的报文。
 */
export function DropDetail(props: {
  readonly theme: Context["theme"]
  readonly copy: ReturnType<typeof resolveMessages>
  readonly locale?: string | undefined
  readonly drop: CacheDrop
  readonly onOpenCompare: () => void
  readonly onOpenNode: (node: CacheDropNode, path: readonly string[]) => void
  readonly treeOpen?: () => boolean
  readonly onToggleTree?: () => void
}) {
  const outline = createMemo(() => props.drop.outline ?? [])
  const groups = createMemo(() => groupOutline(outline()))
  const tree = createMemo(() => props.drop.tree ?? [])
  const [localTreeOpen, setLocalTreeOpen] = createSignal(false)
  const treeOpen = () => (props.treeOpen !== undefined ? props.treeOpen() : localTreeOpen())
  const toggleTree = (): void => {
    if (props.onToggleTree !== undefined) props.onToggleTree()
    else setLocalTreeOpen(!localTreeOpen())
  }
  const [openPaths, setOpenPaths] = createSignal<ReadonlySet<string>>(new Set())
  const [openGroups, setOpenGroups] = createSignal<ReadonlySet<string>>(new Set())

  const toggleSetMember = (setter: typeof setOpenPaths, key: string): void => {
    setter((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const excerpt = createMemo(() => {
    const point = props.drop.breakPoint
    if (point === undefined) return undefined
    return splitExcerpt(point)
  })

  return (
    <box flexDirection="column" width="100%" gap={1}>
      <box flexDirection="row" gap={1} flexWrap="wrap">
        <text fg={props.theme.text.base}>
          <b>{props.copy.drops.kind[props.drop.kind ?? "unknown"]}</b>
        </text>
        <text fg={props.theme.text.muted} width={2} flexShrink={0} wrapMode="none">
          {props.copy.drops.causeIcon[props.drop.cause]}
        </text>
        <text fg={props.theme.text.muted} flexShrink={0} wrapMode="none">
          {props.copy.drops.cause[props.drop.cause]}
        </text>
        <text fg={props.theme.text.muted}>{segmentLabel(props.drop.breakPoint)}</text>
        <Show when={props.drop.model}>
          {(model) => <text fg={props.theme.text.muted}>{model()}</text>}
        </Show>
      </box>

      <box flexDirection="row" gap={1} flexWrap="wrap">
        <text fg={props.theme.text.muted}>{props.copy.drops.prev}</text>
        <text fg={props.theme.text.base}>{formatTokens(props.drop.prevPrompt)}</text>
        <text fg={props.theme.text.feedback.success.base}>{`${formatHitRate(props.drop.prevHitRate)}%`}</text>
        <text fg={props.theme.text.muted}>{"→"}</text>
        <text fg={props.theme.text.muted}>{props.copy.drops.cur}</text>
        <text fg={props.theme.text.base}>{formatTokens(props.drop.prompt)}</text>
        <text fg={props.theme.text.feedback.error.base}>{`${formatHitRate(props.drop.hitRate)}%`}</text>
        <text fg={props.theme.text.feedback.error.base}>{`-${(Number.isFinite(props.drop.dropPp) ? props.drop.dropPp : 0).toFixed(1)}pp`}</text>
      </box>

      <Show when={excerpt()}>
        {(split) => (
          <box flexDirection="column" width="100%">
            <text fg={props.theme.text.muted} wrapMode="word">{`${props.copy.drops.break} ${segmentLabel(props.drop.breakPoint)}`}</text>
            <Show when={split().prefix.length > 0}>
              <text fg={props.theme.text.feedback.success.base} wrapMode="word">{`…${split().prefix}`}</text>
            </Show>
            <DiffLine sign="-" text={split().was} color={props.theme.text.feedback.error.base} />
            <DiffLine sign="+" text={split().now} color={props.theme.text.feedback.error.base} />
            <Show when={split().suffix.length > 0}>
              <text fg={props.theme.text.feedback.success.base} wrapMode="word">{`${split().suffix}…`}</text>
            </Show>
          </box>
        )}
      </Show>
      <Show when={props.drop.appended}>
        {(tail) => (
          <box flexDirection="column" width="100%">
            <box flexDirection="row" gap={1} flexWrap="wrap">
              <text fg={props.theme.text.muted}>{props.copy.drops.appended}</text>
              <text fg={props.theme.text.base}>{segmentLabel(tail())}</text>
            </box>
            <DiffLine sign="+" text={tail().after} color={props.theme.text.feedback.success.base} />
          </box>
        )}
      </Show>
      <Show when={props.drop.breakPoint === undefined && props.drop.appended === undefined}>
        <text fg={props.theme.text.muted}>{props.copy.drops.noBreak}</text>
      </Show>

      <box
        flexDirection="row"
        height={1}
        gap={1}
        onMouseDown={() => {
          props.onOpenCompare()
        }}
      >
        <text fg={props.theme.text.feedback.info.base} flexShrink={0} selectable={false}>
          {"›"}
        </text>
        <text fg={props.theme.text.base} selectable={false}>
          {props.copy.drops.openCompare}
        </text>
      </box>

      <Show when={groups().length > 0 || tree().length > 0}>
        <box flexDirection="column" width="100%">
          <box
            flexDirection="row"
            height={1}
            gap={1}
            onMouseDown={() => {
              toggleTree()
            }}
          >
            <text fg={props.theme.text.base} selectable={false}>
              {treeOpen() ? "▼" : "▶"}
            </text>
            <text fg={props.theme.text.muted} selectable={false}>
              {props.copy.drops.structure}
            </text>
          </box>
          <Show when={treeOpen()}>
            <box flexDirection="column" width="100%" flexShrink={0}>
            <Show
              when={tree().length > 0}
              fallback={
                <For each={groups()}>
                  {(group) => (
                    <box flexDirection="column" width="100%" paddingLeft={2} flexShrink={0}>
                      <Show
                        when={group.array}
                        fallback={
                          <text fg={props.theme.text.base} wrapMode="none">
                            {`${group.name} ${props.copy.drops.chars((group.leaves[0]?.chars ?? 0).toLocaleString(props.locale))}`}
                          </text>
                        }
                      >
                        <box
                          flexDirection="row"
                          height={1}
                          gap={1}
                          flexShrink={0}
                          onMouseDown={() => { toggleSetMember(setOpenGroups, group.name) }}
                        >
                          <text fg={props.theme.text.base} selectable={false}>
                            {openGroups().has(group.name) ? "▼" : "▶"}
                          </text>
                          <text fg={props.theme.text.base} wrapMode="none" selectable={false}>{`${group.name} (${group.leaves.length.toString()})`}</text>
                        </box>
                        <Show when={openGroups().has(group.name)}>
                          <scrollbox height={Math.min(10, group.leaves.length)} width="100%" scrollY={true} flexShrink={0}>
                            <For each={group.leaves}>
                              {(leaf) => (
                                <box paddingLeft={2} flexShrink={0}>
                                  <text fg={props.theme.text.muted} wrapMode="none">
                                    {`${leaf.label} ${props.copy.drops.chars(leaf.chars.toLocaleString(props.locale))}`}
                                  </text>
                                </box>
                              )}
                            </For>
                          </scrollbox>
                        </Show>
                      </Show>
                    </box>
                  )}
                </For>
              }
            >
              <For each={tree()}>
                {(node) => (
                  <TreeNode
                    node={node}
                    path={[node.key]}
                    depth={1}
                    open={openPaths}
                    toggle={(path) => { toggleSetMember(setOpenPaths, path) }}
                    onOpen={props.onOpenNode}
                    theme={props.theme}
                    copy={props.copy}
                    locale={props.locale}
                  />
                )}
              </For>
            </Show>
            </box>
          </Show>
        </box>
      </Show>
    </box>
  )
}
