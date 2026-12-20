/**
 * TUI 设置面板顶栏、侧边/顶部导航栏与行列表滚动区组件。
 *
 * 输入：主题、标题、更新徽章、分页列表、当前页与行数据、悬停状态与交互回调。
 * 输出：`SettingsHeader`、`SettingsTabNav` 与 `SettingsRowList`。
 * 预期：严格单行防折行，所有响应式状态（选中/悬停/宽度）均在 JSX 表达式或 thunk 内惰性求值。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { ScrollBoxRenderable } from "@opentui/core"
import { createSignal, For, Show } from "solid-js"

import type { HeaderUpdateBadge, SettingsRow, SettingsTab, StepperRow, TextRow } from "./kit-types.ts"
import { SettingsRowControl, treePrefix } from "./ui-kit-controls.tsx"
import { displayWidth, hoverProps, StaticText } from "./ui-kit-primitives.tsx"

function badgeColor(
  theme: Context["theme"],
  tone: HeaderUpdateBadge["tone"],
  hovered: boolean,
) {
  if (hovered) {
    return tone === "muted" ? theme.text.feedback.info.base : theme.text.base
  }
  if (tone === "warning") return theme.text.feedback.warning.base
  if (tone === "error") return theme.text.feedback.error.base
  return theme.text.muted
}

/** 顶栏：标题 + 可选版本/更新徽章 + esc。 */
export function SettingsHeader(props: {
  readonly theme: Context["theme"]
  readonly title: string
  readonly updateBadge: () => HeaderUpdateBadge | undefined
  readonly onTriggerBadge: (badge: HeaderUpdateBadge) => void
  readonly onClose: () => void
}) {
  const [escHovered, setEscHovered] = createSignal<boolean>(false)
  const [badgeHovered, setBadgeHovered] = createSignal<boolean>(false)
  return (
    <box flexDirection="row" justifyContent="space-between" width="100%" gap={2}>
      <text fg={props.theme.text.base} wrapMode="none" flexShrink={1}>
        <b>{props.title}</b>
      </text>
      <box flexDirection="row" gap={2} flexShrink={0}>
        <Show when={props.updateBadge()}>
          {(badge) => (
            <box
              backgroundColor={badgeHovered() ? props.theme.background.raised.high : props.theme.background.base}
              onMouseOver={() => { setBadgeHovered(true) }}
              onMouseOut={() => { setBadgeHovered(false) }}
              onMouseUp={() => { props.onTriggerBadge(badge()) }}
            >
              <StaticText fg={badgeColor(props.theme, badge().tone, badgeHovered())}>{badge().label}</StaticText>
            </box>
          )}
        </Show>
        <StaticText
          fg={escHovered() ? props.theme.text.feedback.error.base : props.theme.text.muted}
          onHover={setEscHovered}
          onClick={props.onClose}
        >
          esc
        </StaticText>
      </box>
    </box>
  )
}

/** 导航栏：宽终端左列、窄终端顶部横排。 */
export function SettingsTabNav(props: {
  readonly theme: Context["theme"]
  readonly tabs: readonly SettingsTab[]
  readonly activeTabId: () => string | undefined
  readonly isWide: () => boolean
  readonly navWidth: number
  readonly onSelectTab: (tabId: string) => void
}) {
  const [hoveredTabId, setHoveredTabId] = createSignal<string | undefined>(undefined)
  return (
    <box
      flexDirection={props.isWide() ? "column" : "row"}
      width={props.isWide() ? props.navWidth : "100%"}
      flexShrink={0}
      gap={props.isWide() ? 0 : 2}
    >
      <For each={props.tabs}>
        {(tab) => {
          const selected = () => tab.id === props.activeTabId()
          const hovered = () => hoveredTabId() === tab.id
          const fg = () =>
            selected() ? props.theme.text.base : hovered() ? props.theme.text.feedback.info.base : props.theme.text.muted
          return (
            <box
              height={1}
              backgroundColor={selected() || hovered() ? props.theme.background.raised.high : props.theme.background.base}
              {...hoverProps(hoveredTabId, setHoveredTabId, tab.id)}
              onMouseUp={() => { props.onSelectTab(tab.id) }}
            >
              <StaticText fg={fg()}>{selected() ? <b>{`▸ ${tab.label}`}</b> : `  ${tab.label}`}</StaticText>
            </box>
          )
        }}
      </For>
    </box>
  )
}

/** 右侧设置项滚动列表。 */
export function SettingsRowList(props: {
  readonly theme: Context["theme"]
  readonly rows: readonly SettingsRow[]
  readonly focusedIndex: () => number
  readonly listWidth: () => number
  readonly onRef: (el: ScrollBoxRenderable) => void
  readonly onActivateRow: (index: number, row: Exclude<SettingsRow, { readonly kind: "header" | "note" }>) => void
  readonly onStartInlineEdit: (row: StepperRow | TextRow) => void
}) {
  const [hoveredRowId, setHoveredRowId] = createSignal<string | undefined>(undefined)
  const [hoveredSeg, setHoveredSeg] = createSignal<string | undefined>(undefined)
  const [hoveredStep, setHoveredStep] = createSignal<string | undefined>(undefined)
  return (
    <scrollbox ref={props.onRef} scrollY={true} flexGrow={1} width="100%">
      <For each={props.rows}>
        {(row, idx) => {
          if (row.kind === "header") {
            return (
              <box height={1} marginTop={idx() > 0 ? 1 : 0}>
                <StaticText fg={props.theme.text.muted}>
                  <b>{`  ${row.label}`}</b>
                </StaticText>
              </box>
            )
          }
          if (row.kind === "note") {
            return (
              <box paddingLeft={row.indent === 1 ? 5 : 2}>
                <text fg={props.theme.text.muted} wrapMode="word" selectable={false}>
                  {row.text}
                </text>
              </box>
            )
          }
          const active = () => idx() === props.focusedIndex()
          const hovered = () => hoveredRowId() === row.id
          const muted = row.dimmed === true
          const prefix = treePrefix(row)
          const labelCols = 2 + displayWidth(prefix) + displayWidth(row.label) + (row.badge ? 2 : 0)
          const maxValueCols = () => Math.max(12, props.listWidth() - labelCols - 4)
          const arrowFg = () =>
            active()
              ? props.theme.text.feedback.success.base
              : hovered() ? props.theme.text.feedback.info.base : props.theme.text.muted
          return (
            <box
              id={`settings-row-${row.id}`}
              flexDirection="row"
              justifyContent="space-between"
              width="100%"
              height={1}
              gap={2}
              backgroundColor={active() || hovered() ? props.theme.background.raised.high : props.theme.background.base}
              {...hoverProps(hoveredRowId, setHoveredRowId, row.id)}
              onMouseUp={() => { props.onActivateRow(idx(), row) }}
            >
              <box flexDirection="row" flexShrink={0}>
                <StaticText fg={arrowFg()}>{active() ? "▸ " : "  "}</StaticText>
                <Show when={prefix.length > 0}>
                  <StaticText fg={props.theme.text.muted}>{prefix}</StaticText>
                </Show>
                <StaticText fg={muted ? props.theme.text.muted : props.theme.text.base}>{row.label}</StaticText>
                <Show when={row.badge !== undefined}>
                  <StaticText fg={row.badge === "overridden" ? props.theme.text.feedback.warning.base : props.theme.text.muted}>
                    {row.badge === "overridden" ? " *" : " ↳"}
                  </StaticText>
                </Show>
              </box>
              <box flexDirection="row" flexShrink={0}>
                <SettingsRowControl
                  theme={props.theme}
                  row={row}
                  rowHovered={hovered}
                  maxValueCols={maxValueCols()}
                  hoveredSeg={hoveredSeg}
                  setHoveredSeg={setHoveredSeg}
                  hoveredStep={hoveredStep}
                  setHoveredStep={setHoveredStep}
                  onStartInlineEdit={props.onStartInlineEdit}
                />
              </box>
            </box>
          )
        }}
      </For>
    </scrollbox>
  )
}
