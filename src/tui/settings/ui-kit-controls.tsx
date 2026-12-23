/**
 * TUI 设置面板控件渲染器与子视图组件。
 *
 * 输入：设置行定义、主题、响应式悬停状态与交互回调。
 * 输出：作用域切换栏 `SettingsScopeBar`、内联选择器 `SettingsPickerOverlay`、内联编辑条 `SettingsInlineEditBar` 与行控件 `SettingsRowControl`。
 * 预期：全部控件严格单行防折行，悬停/选中态仅在 JSX 表达式或 thunk 内惰性读取信号。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { TextareaRenderable } from "@opentui/core"
import { createSignal, For, Show } from "solid-js"

import type { ScopeChip, SelectOption, SettingsRow, StepperRow, TextRow } from "./kit-types.ts"
import {
  fitSingleLine,
  FocusTextarea,
  HoverButton,
  hoverProps,
  keyedHover,
  SearchBar,
  StaticText,
  StepperButton,
} from "./ui-kit-primitives.tsx"

export type InlineEditState =
  | { readonly kind: "stepper"; readonly row: StepperRow }
  | { readonly kind: "text"; readonly row: TextRow }

export interface PickerState {
  readonly title: string
  readonly current: string
  readonly options: readonly SelectOption[]
  readonly onPick: (value: string) => void | Promise<void>
}

export function treePrefix(row: SettingsRow): string {
  if (row.kind === "header" || row.kind === "note" || row.indent !== 1) return ""
  return row.isLastChild === true ? "└─ " : "├─ "
}

/** 可选作用域切换栏（如 全局默认 / 当前模型 / + 添加）。 */
export function SettingsScopeBar(props: {
  readonly theme: Context["theme"]
  readonly scopes: readonly ScopeChip[]
  readonly focusedIndex?: () => number | undefined
  readonly onSelectScope?: ((scopeId: string) => void | Promise<void>) | undefined
  readonly onAddScope?: (() => void | Promise<void>) | undefined
  readonly deferSubDialog: (task: () => void | Promise<void>) => void
}) {
  const [hoveredScopeId, setHoveredScopeId] = createSignal<string | undefined>(undefined)
  const addFocused = () => props.focusedIndex?.() === props.scopes.length
  return (
    <box flexDirection="row" flexWrap="wrap" gap={1} width="100%">
      <For each={props.scopes}>
        {(scope, idx) => {
          const hovered = () => hoveredScopeId() === scope.id
          const focused = () => props.focusedIndex?.() === idx()
          const fg = () =>
            focused()
              ? props.theme.text.feedback.success.base
              : scope.active
                ? props.theme.text.base
                : hovered()
                  ? props.theme.text.feedback.info.base
                  : props.theme.text.muted
          const labelText = () => (focused() ? `▸ ${scope.label}` : scope.label)
          return (
            <box
              backgroundColor={
                focused() || scope.active || hovered()
                  ? props.theme.background.raised.high
                  : props.theme.background.base
              }
              paddingLeft={1}
              paddingRight={1}
              {...hoverProps(hoveredScopeId, setHoveredScopeId, scope.id)}
              onMouseUp={() => { void props.onSelectScope?.(scope.id) }}
            >
              <StaticText fg={fg()}>{scope.active || focused() ? <b>{labelText()}</b> : labelText()}</StaticText>
            </box>
          )
        }}
      </For>
      <Show when={props.onAddScope !== undefined}>
        <Show
          when={addFocused()}
          fallback={
            <HoverButton
              theme={props.theme}
              label="+"
              onPress={() => {
                const add = props.onAddScope
                if (add !== undefined) props.deferSubDialog(() => add())
              }}
            />
          }
        >
          <box
            flexShrink={0}
            paddingLeft={1}
            paddingRight={1}
            backgroundColor={props.theme.background.raised.high}
            onMouseUp={(event) => {
              event.stopPropagation()
              const add = props.onAddScope
              if (add !== undefined) props.deferSubDialog(() => add())
            }}
          >
            <StaticText fg={props.theme.text.feedback.success.base}>
              <b>{"▸ +"}</b>
            </StaticText>
          </box>
        </Show>
      </Show>
    </box>
  )
}

/** 内联可搜索选择器覆盖视图。 */
export function SettingsPickerOverlay(props: {
  readonly theme: Context["theme"]
  readonly picker: PickerState
  readonly options: readonly SelectOption[]
  readonly activeIndex: number
  readonly height: number
  readonly searchPlaceholder: string
  readonly onQueryChange: (text: string) => void
  readonly onPick: (option: SelectOption) => void
}) {
  const [hoveredPickerIdx, setHoveredPickerIdx] = createSignal<number | undefined>(undefined)
  const [query, setQuery] = createSignal("")
  return (
    <box flexDirection="column" gap={1} height={props.height} width="100%">
      <text fg={props.theme.text.base} wrapMode="none">
        <b>{props.picker.title}</b>
      </text>
      <SearchBar
        theme={props.theme}
        value={query()}
        placeholder={props.searchPlaceholder}
        onChange={(text) => {
          setQuery(text)
          props.onQueryChange(text)
        }}
        countText={`${String(props.options.length)}/${String(props.picker.options.length)}`}
        countEmpty={props.options.length === 0}
      />
      <scrollbox scrollY={true} flexGrow={1} width="100%">
        <For each={props.options}>
          {(option, idx) => {
            const active = () => idx() === props.activeIndex
            const hovered = () => hoveredPickerIdx() === idx()
            const isCurrent = () => option.value === props.picker.current
            return (
              <box
                flexDirection="row"
                justifyContent="space-between"
                width="100%"
                height={1}
                gap={2}
                backgroundColor={active() || hovered() ? props.theme.background.raised.high : props.theme.background.base}
                {...hoverProps(hoveredPickerIdx, setHoveredPickerIdx, idx)}
                onMouseUp={() => { props.onPick(option) }}
              >
                <StaticText fg={hovered() ? props.theme.text.feedback.info.base : props.theme.text.base}>
                  {`${active() ? "▸ " : "  "}${option.label}${isCurrent() ? " ●" : ""}`}
                </StaticText>
                <Show when={option.detail !== undefined}>
                  <StaticText fg={props.theme.text.muted}>{option.detail ?? ""}</StaticText>
                </Show>
              </box>
            )
          }}
        </For>
      </scrollbox>
    </box>
  )
}

/** 原地内联编辑条（不关主窗、不跳光标）。 */
export function SettingsInlineEditBar(props: {
  readonly theme: Context["theme"]
  readonly editing: InlineEditState
  readonly error: string | undefined
  readonly onChange: (text: string) => void
  readonly onRef: (el: TextareaRenderable) => void
}) {
  return (
    <box flexDirection="column" gap={0} width="100%">
      <box flexDirection="row" gap={1} width="100%">
        <text fg={props.theme.text.base} wrapMode="none" flexShrink={0}>
          <b>{`${props.editing.row.label}:`}</b>
        </text>
        <FocusTextarea
          theme={props.theme}
          flexGrow={1}
          initialValue={props.editing.row.initialEdit}
          placeholder={props.editing.row.placeholder ?? ""}
          onChange={props.onChange}
          onRef={props.onRef}
        />
      </box>
      <Show when={props.error !== undefined}>
        <StaticText fg={props.theme.text.feedback.error.base}>{props.error ?? ""}</StaticText>
      </Show>
    </box>
  )
}

/** 右侧单行控件渲染：开关 / 分段 / 下拉 / 步进器 / 文本 / 动作。 */
export function SettingsRowControl(props: {
  readonly theme: Context["theme"]
  readonly row: Exclude<SettingsRow, { readonly kind: "header" | "note" }>
  readonly rowHovered: () => boolean
  readonly maxValueCols: () => number
  readonly hoveredSeg: () => string | undefined
  readonly setHoveredSeg: (value: string | undefined) => void
  readonly hoveredStep: () => string | undefined
  readonly setHoveredStep: (value: string | undefined) => void
  readonly onStartInlineEdit: (row: StepperRow | TextRow) => void
}) {
  const row = props.row
  const theme = () => props.theme
  const muted = row.dimmed === true
  const valueFg = () =>
    props.rowHovered() ? theme().text.feedback.info.base : muted ? theme().text.muted : theme().text.base

  if (row.kind === "toggle") {
    const fg = () =>
      row.value
        ? muted ? theme().text.muted : theme().text.feedback.success.base
        : props.rowHovered() ? theme().text.base : theme().text.muted
    return <StaticText fg={fg()}>{row.value ? "[●]" : "[○]"}</StaticText>
  }
  if (row.kind === "segment") {
    return (
      <box flexDirection="row" gap={0} flexShrink={0}>
        <For each={row.options}>
          {(option, idx) => {
            const selected = option.value === row.value
            const segKey = `${row.id}:${option.value}`
            const segFg = () =>
              props.hoveredSeg() === segKey
                ? theme().text.feedback.info.base
                : selected && !muted ? theme().text.base : theme().text.muted
            return (
              <>
                <Show when={idx() > 0}>
                  <StaticText fg={theme().text.muted}>{" │ "}</StaticText>
                </Show>
                <StaticText
                  fg={segFg()}
                  onHover={keyedHover(props.hoveredSeg, props.setHoveredSeg, segKey)}
                  onClick={(event) => {
                    event.stopPropagation()
                    void row.onChange(option.value)
                  }}
                >
                  {selected ? <b>{option.label}</b> : option.label}
                </StaticText>
              </>
            )
          }}
        </For>
      </box>
    )
  }
  if (row.kind === "select") {
    return (
      <box flexDirection="row" gap={1} flexShrink={0}>
        <StaticText fg={valueFg()}>{fitSingleLine(row.display, Math.max(6, props.maxValueCols() - 2))}</StaticText>
        <StaticText fg={props.rowHovered() ? theme().text.feedback.info.base : theme().text.muted}>▾</StaticText>
      </box>
    )
  }
  if (row.kind === "stepper") {
    const minusKey = `${row.id}:-`
    const valKey = `${row.id}:val`
    const plusKey = `${row.id}:+`
    const stepHover = (key: string) => keyedHover(props.hoveredStep, props.setHoveredStep, key)
    return (
      <box flexDirection="row" gap={1} flexShrink={0}>
        <StepperButton
          theme={theme()}
          label="◀"
          active={props.hoveredStep() === minusKey}
          muted={muted}
          onHover={stepHover(minusKey)}
          onClick={() => { void row.onStep(-1) }}
        />
        <StepperButton
          theme={theme()}
          label={row.display}
          active={props.hoveredStep() === valKey}
          muted={muted}
          onHover={stepHover(valKey)}
          onClick={() => { props.onStartInlineEdit(row) }}
        />
        <StepperButton
          theme={theme()}
          label="▶"
          active={props.hoveredStep() === plusKey}
          muted={muted}
          onHover={stepHover(plusKey)}
          onClick={() => { void row.onStep(1) }}
        />
        <Show when={row.preview !== undefined && row.preview.length > 0}>
          <StaticText fg={theme().text.muted}>{row.preview ?? ""}</StaticText>
        </Show>
      </box>
    )
  }
  if (row.kind === "text") {
    return <StaticText fg={valueFg()}>{fitSingleLine(row.display, props.maxValueCols())}</StaticText>
  }
  return (
    <StaticText fg={props.rowHovered() ? theme().text.feedback.info.base : theme().text.muted}>
      {row.detail !== undefined ? fitSingleLine(row.detail, props.maxValueCols()) : "›"}
    </StaticText>
  )
}
