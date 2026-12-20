/**
 * 通用单窗双栏 TUI 设置面板组件。
 *
 * 输入：TUI 上下文、标题、分页树、可选作用域栏、可选更新徽章与本地化文案。
 * 输出：单窗双栏 SolidJS 设置中心（严格单行防折行、全控件含 + 号悬浮变色、延迟子弹窗防闪退、全量 i18n）。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { MouseEvent, ScrollBoxRenderable, TextareaRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"

import { resolveMessages } from "../../i18n/index.ts"
import { charDisplayWidth, displayWidth, truncateDisplay } from "../../shared/display-width.ts"
import { bindCommands } from "../keymap.ts"
import {
  cycleValue,
  isFocusableRow,
  nextFocusableIndex,
  type HeaderUpdateBadge,
  type ScopeChip,
  type SelectOption,
  type SettingsRow,
  type SettingsTab,
  type StepperRow,
  type TextRow,
} from "./kit-types.ts"

export { displayWidth }

const WIDE_BREAKPOINT = 72
const NAV_WIDTH = 16
const INLINE_CYCLE_LIMIT = 6

export interface SettingsUiCopy {
  readonly footerHint: string
  readonly footerHintEditing: string
  readonly footerHintPicker: string
  readonly searchPlaceholder: string
  readonly invalidInput: string
}

function defaultUiCopy(): SettingsUiCopy {
  const s = resolveMessages(undefined).settings
  return {
    footerHint: s.footerHint,
    footerHintEditing: s.footerHintEditing,
    footerHintPicker: s.footerHintPicker,
    searchPlaceholder: s.searchPlaceholder,
    invalidInput: s.invalidInput,
  }
}

type InlineEditState =
  | { readonly kind: "stepper"; readonly row: StepperRow }
  | { readonly kind: "text"; readonly row: TextRow }

interface PickerState {
  readonly title: string
  readonly current: string
  readonly options: readonly SelectOption[]
  readonly onPick: (value: string) => void | Promise<void>
}

export interface SettingsPanelProps {
  readonly context: Context
  readonly title: string
  readonly tabs: () => readonly SettingsTab[]
  readonly scopes?: () => readonly ScopeChip[]
  readonly onSelectScope?: (scopeId: string) => void | Promise<void>
  readonly onCycleScope?: (delta: -1 | 1) => void | Promise<void>
  readonly onAddScope?: () => void | Promise<void>
  readonly updateBadge?: () => HeaderUpdateBadge | undefined
  readonly uiCopy?: () => SettingsUiCopy
  readonly footerHint?: () => string
  readonly initialTabId?: string
}

function takeHead(text: string, maxCols: number): string {
  let width = 0
  let out = ""
  for (const ch of text) {
    const w = charDisplayWidth(ch.codePointAt(0) ?? 0)
    if (width + w > maxCols) break
    out += ch
    width += w
  }
  return out
}

function takeTail(text: string, maxCols: number): string {
  const chars = Array.from(text)
  let width = 0
  let start = chars.length
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const ch = chars[i] ?? ""
    const w = charDisplayWidth(ch.codePointAt(0) ?? 0)
    if (width + w > maxCols) break
    width += w
    start = i
  }
  return chars.slice(start).join("")
}

export function fitSingleLine(text: string, maxCols: number): string {
  const budget = Math.max(4, maxCols)
  if (displayWidth(text) <= budget) return text
  if (text.includes("@") && budget >= 12) {
    const tailBudget = Math.min(12, Math.floor((budget - 1) / 2))
    const headBudget = Math.max(3, budget - 1 - tailBudget)
    return `${takeHead(text, headBudget)}…${takeTail(text, tailBudget)}`
  }
  return truncateDisplay(text, budget)
}

function treePrefix(row: SettingsRow): string {
  if (row.kind === "header" || row.kind === "note" || row.indent !== 1) return ""
  return row.isLastChild === true ? "└─ " : "├─ "
}

/** 统一单行自动聚焦输入框：供 SettingsPanel 内联编辑/搜索与 sub-dialogs 复用。 */
export function FocusTextarea(props: {
  readonly theme: Context["theme"]
  readonly initialValue: string
  readonly placeholder: string
  readonly flexGrow?: number
  readonly onChange: (text: string) => void
  readonly onRef?: (el: TextareaRenderable) => void
}) {
  let node: TextareaRenderable | undefined
  return (
    <textarea
      height={1}
      {...(props.flexGrow === undefined ? {} : { flexGrow: props.flexGrow })}
      wrapMode="none"
      initialValue={props.initialValue}
      placeholder={props.placeholder}
      placeholderColor={props.theme.text.muted}
      textColor={props.theme.text.formfield.base}
      focusedTextColor={props.theme.text.formfield.base}
      cursorColor={props.theme.text.base}
      onContentChange={() => {
        props.onChange(node?.plainText ?? "")
      }}
      ref={(el: TextareaRenderable) => {
        node = el
        props.onRef?.(el)
        setTimeout(() => {
          if (!el.isDestroyed) el.focus()
        }, 1)
      }}
    />
  )
}

/** 步进器按钮（◀ / 值 / ▶）：统一悬浮高亮与阻止冒泡点击。 */
function StepperButton(props: {
  readonly theme: Context["theme"]
  readonly label: string
  readonly active: boolean
  readonly muted: boolean
  readonly onHover: (entering: boolean) => void
  readonly onClick: () => void
}) {
  return (
    <text
      fg={
        props.active
          ? props.theme.text.feedback.info.base
          : props.muted
            ? props.theme.text.muted
            : props.theme.text.base
      }
      wrapMode="none"
      selectable={false}
      onMouseOver={() => {
        props.onHover(true)
      }}
      onMouseOut={() => {
        props.onHover(false)
      }}
      onMouseUp={(event: MouseEvent) => {
        event.stopPropagation()
        props.onClick()
      }}
    >
      {props.label}
    </text>
  )
}

export function SettingsPanel(props: SettingsPanelProps) {
  const theme = props.context.theme
  const [tabId, setTabId] = createSignal<string>(props.initialTabId ?? props.tabs()[0]?.id ?? "")
  const [cursorByTab, setCursorByTab] = createSignal<Readonly<Record<string, number>>>({})
  const [editing, setEditing] = createSignal<InlineEditState | undefined>(undefined)
  const [editText, setEditText] = createSignal<string>("")
  const [editError, setEditError] = createSignal<string | undefined>(undefined)
  const [picker, setPicker] = createSignal<PickerState | undefined>(undefined)
  const [pickerQuery, setPickerQuery] = createSignal<string>("")
  const [pickerIndex, setPickerIndex] = createSignal<number>(0)

  const [escHovered, setEscHovered] = createSignal<boolean>(false)
  const [badgeHovered, setBadgeHovered] = createSignal<boolean>(false)
  const [hoveredScopeId, setHoveredScopeId] = createSignal<string | undefined>(undefined)
  const [addScopeHovered, setAddScopeHovered] = createSignal<boolean>(false)
  const [hoveredTabId, setHoveredTabId] = createSignal<string | undefined>(undefined)
  const [hoveredRowId, setHoveredRowId] = createSignal<string | undefined>(undefined)
  const [hoveredSeg, setHoveredSeg] = createSignal<string | undefined>(undefined)
  const [hoveredStep, setHoveredStep] = createSignal<string | undefined>(undefined)
  const [hoveredPickerIdx, setHoveredPickerIdx] = createSignal<number | undefined>(undefined)

  let listBox: ScrollBoxRenderable | undefined
  let editArea: TextareaRenderable | undefined
  let subDialogPending = false

  const uiCopy = createMemo<SettingsUiCopy>(() => props.uiCopy?.() ?? defaultUiCopy())

  const deferSubDialog = (task: () => void | Promise<void>): void => {
    if (subDialogPending) return
    subDialogPending = true
    setTimeout(() => {
      void Promise.resolve(task()).finally(() => {
        subDialogPending = false
      })
    }, 0)
  }

  const activeTab = createMemo<SettingsTab | undefined>(() => {
    const list = props.tabs()
    return list.find((tab) => tab.id === tabId()) ?? list[0]
  })

  const rows = createMemo<readonly SettingsRow[]>(() => activeTab()?.rows ?? [])

  const focusedIndex = createMemo<number>(() => {
    const tab = activeTab()
    if (tab === undefined) return -1
    const saved = cursorByTab()[tab.id]
    if (saved !== undefined) {
      const candidate = tab.rows[saved]
      if (candidate !== undefined && isFocusableRow(candidate)) return saved
    }
    return tab.rows.findIndex(isFocusableRow)
  })

  const focusedRow = createMemo<SettingsRow | undefined>(() => {
    const index = focusedIndex()
    return index >= 0 ? rows()[index] : undefined
  })

  const setCursor = (index: number): void => {
    const tab = activeTab()
    if (tab === undefined || index < 0) return
    setCursorByTab((prev) => ({ ...prev, [tab.id]: index }))
  }

  const moveCursor = (delta: -1 | 1): void => {
    const next = nextFocusableIndex(rows(), focusedIndex(), delta)
    if (next >= 0) setCursor(next)
  }

  const switchTab = (delta: -1 | 1): void => {
    const list = props.tabs()
    if (list.length <= 1) return
    const currentIdx = Math.max(
      0,
      list.findIndex((tab) => tab.id === activeTab()?.id),
    )
    const next = list[(currentIdx + delta + list.length) % list.length]
    if (next !== undefined) setTabId(next.id)
  }

  createEffect(() => {
    const row = focusedRow()
    if (row === undefined) return
    try {
      listBox?.scrollChildIntoView(`settings-row-${row.id}`)
    } catch {
      // 刚切页时滚动容器尚未挂载
    }
  })

  const filteredPickerOptions = createMemo<readonly SelectOption[]>(() => {
    const current = picker()
    if (current === undefined) return []
    const needle = pickerQuery().trim().toLowerCase()
    if (needle.length === 0) return current.options
    return current.options.filter((opt) =>
      `${opt.label} ${opt.value} ${opt.detail ?? ""}`.toLowerCase().includes(needle),
    )
  })

  const openPicker = (state: PickerState): void => {
    setPicker(state)
    setPickerQuery("")
    const initialIdx = Math.max(
      0,
      state.options.findIndex((opt) => opt.value === state.current),
    )
    setPickerIndex(initialIdx)
  }

  const startInlineEdit = (row: StepperRow | TextRow): void => {
    setEditText(row.initialEdit)
    setEditError(undefined)
    setEditing(row.kind === "stepper" ? { kind: "stepper", row } : { kind: "text", row })
  }

  const commitInlineEdit = (): void => {
    const current = editing()
    if (current === undefined) return
    const raw = editArea?.plainText ?? editText()
    if (current.kind === "stepper") {
      const parsed = current.row.parse(raw)
      if (parsed === undefined) {
        setEditError(uiCopy().invalidInput)
        return
      }
      setEditing(undefined)
      setEditError(undefined)
      void current.row.onCommit(parsed)
      return
    }
    const err = current.row.validate?.(raw)
    if (err !== undefined) {
      setEditError(err)
      return
    }
    setEditing(undefined)
    setEditError(undefined)
    void current.row.onCommit(raw)
  }

  const activateRow = (row: SettingsRow): void => {
    if (row.kind === "header" || row.kind === "note") return
    if (row.kind === "toggle") {
      void row.onToggle()
      return
    }
    if (row.kind === "segment") {
      const next = cycleValue(row.options, row.value, 1)
      if (next !== undefined) void row.onChange(next)
      return
    }
    if (row.kind === "select") {
      openPicker({
        title: row.label,
        current: row.value,
        options: row.options,
        onPick: (value) => row.onChange(value),
      })
      return
    }
    if (row.kind === "stepper" || row.kind === "text") {
      startInlineEdit(row)
      return
    }
    deferSubDialog(() => row.onRun())
  }

  const adjustRow = (row: SettingsRow, delta: -1 | 1): void => {
    if (row.kind === "toggle") {
      void row.onToggle()
      return
    }
    if (row.kind === "segment") {
      const next = cycleValue(row.options, row.value, delta)
      if (next !== undefined) void row.onChange(next)
      return
    }
    if (row.kind === "select" && row.options.length <= INLINE_CYCLE_LIMIT) {
      const next = cycleValue(row.options, row.value, delta)
      if (next !== undefined) void row.onChange(next)
      return
    }
    if (row.kind === "stepper") {
      void row.onStep(delta)
    }
  }

  const km = resolveMessages(undefined).settings.keymap
  props.context.keymap.layer(() => ({
    mode: "modal",
    enabled: editing() === undefined && picker() === undefined,
    priority: 10,
    commands: bindCommands(
      [
        ["up", () => { moveCursor(-1); }, { title: km.up }],
        ["k", () => { moveCursor(-1); }, { title: km.up }],
        ["down", () => { moveCursor(1); }, { title: km.down }],
        ["j", () => { moveCursor(1); }, { title: km.down }],
        ["left", () => { const row = focusedRow(); if (row !== undefined) adjustRow(row, -1) }, { title: km.adjustDown }],
        ["h", () => { const row = focusedRow(); if (row !== undefined) adjustRow(row, -1) }, { title: km.adjustDown }],
        ["right", () => { const row = focusedRow(); if (row !== undefined) adjustRow(row, 1) }, { title: km.adjustUp }],
        ["l", () => { const row = focusedRow(); if (row !== undefined) adjustRow(row, 1) }, { title: km.adjustUp }],
        ["space", () => { const row = focusedRow(); if (row !== undefined) activateRow(row) }, { title: km.toggle }],
        ["enter", () => { const row = focusedRow(); if (row !== undefined) activateRow(row) }, { title: km.activate }],
        [
          "r",
          () => {
            const row = focusedRow()
            if (row !== undefined && row.kind !== "header" && row.kind !== "note") void row.onReset?.()
          },
          { title: km.reset },
        ],
        ["tab", () => { switchTab(1); }, { title: km.nextTab }],
        ["shift+tab", () => { switchTab(-1); }, { title: km.prevTab }],
        ["[", () => { void props.onCycleScope?.(-1) }, { title: km.prevScope }],
        ["]", () => { void props.onCycleScope?.(1) }, { title: km.nextScope }],
        [
          "u",
          () => {
            const badge = props.updateBadge?.()
            if (badge !== undefined) deferSubDialog(() => badge.onTrigger())
          },
          { title: km.update },
        ],
        ["escape", () => { props.context.ui.dialog.clear(); }, { title: km.close }],
      ],
      { group: km.group },
    ),
  }))

  props.context.keymap.layer(() => ({
    mode: "modal",
    enabled: editing() !== undefined,
    priority: 20,
    commands: bindCommands(
      [
        ["enter", commitInlineEdit, { title: km.commit }],
        [
          "escape",
          () => {
            setEditing(undefined)
            setEditError(undefined)
          },
          { title: km.cancelEdit },
        ],
      ],
      { group: km.group },
    ),
  }))

  props.context.keymap.layer(() => ({
    mode: "modal",
    enabled: picker() !== undefined,
    priority: 20,
    commands: bindCommands(
      [
        ["up", () => setPickerIndex((idx) => Math.max(0, idx - 1)), { title: km.pickerUp }],
        [
          "down",
          () => {
            const max = Math.max(0, filteredPickerOptions().length - 1)
            setPickerIndex((idx) => Math.min(max, idx + 1))
          },
          { title: km.pickerDown },
        ],
        [
          "enter",
          () => {
            const current = picker()
            const chosen = filteredPickerOptions()[pickerIndex()]
            if (current === undefined || chosen === undefined) return
            setPicker(undefined)
            void current.onPick(chosen.value)
          },
          { title: km.pickerSelect },
        ],
        ["escape", () => { setPicker(undefined); }, { title: km.pickerClose }],
      ],
      { group: km.group },
    ),
  }))

  const isWide = createMemo(() => {
    const width = props.context.renderer.width
    return !Number.isFinite(width) || width <= 0 || width >= WIDE_BREAKPOINT
  })

  const listWidth = createMemo(() => {
    const rawWidth = props.context.renderer.width
    const effective = Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : 84
    const dialogWidth = Math.max(44, Math.min(84, effective - 4))
    return isWide() ? Math.max(24, dialogWidth - NAV_WIDTH - 8) : Math.max(24, dialogWidth - 6)
  })

  const bodyHeight = createMemo(() => {
    const height = props.context.renderer.height
    if (!Number.isFinite(height) || height <= 0) return 18
    return Math.max(8, Math.min(24, height - 10))
  })

  const badgeColor = (tone: HeaderUpdateBadge["tone"], hovered: boolean) => {
    if (hovered) {
      return tone === "muted" ? theme.text.feedback.info.base : theme.text.base
    }
    if (tone === "warning") return theme.text.feedback.warning.base
    if (tone === "error") return theme.text.feedback.error.base
    return theme.text.muted
  }

  const footerText = createMemo(() => {
    if (picker() !== undefined) return uiCopy().footerHintPicker
    if (editing() !== undefined) return uiCopy().footerHintEditing
    return props.footerHint?.() ?? uiCopy().footerHint
  })

  const renderControl = (
    row: Exclude<SettingsRow, { readonly kind: "header" | "note" }>,
    rowHovered: () => boolean,
    maxValueCols: number,
  ) => {
    const muted = row.dimmed === true
    if (row.kind === "toggle") {
      return (
        <text
          fg={
            row.value
              ? muted
                ? theme.text.muted
                : theme.text.feedback.success.base
              : rowHovered()
                ? theme.text.base
                : theme.text.muted
          }
          wrapMode="none"
          selectable={false}
        >
          {row.value ? "[●]" : "[○]"}
        </text>
      )
    }
    if (row.kind === "segment") {
      return (
        <box flexDirection="row" gap={0} flexShrink={0}>
          <For each={row.options}>
            {(option, idx) => {
              const selected = option.value === row.value
              const segKey = `${row.id}:${option.value}`
              const segHovered = () => hoveredSeg() === segKey
              return (
                <>
                  <Show when={idx() > 0}>
                    <text fg={theme.text.muted} wrapMode="none" selectable={false}>
                      {" │ "}
                    </text>
                  </Show>
                  <text
                    fg={
                      segHovered()
                        ? theme.text.feedback.info.base
                        : selected && !muted
                          ? theme.text.base
                          : theme.text.muted
                    }
                    wrapMode="none"
                    selectable={false}
                    onMouseOver={() => {
                      setHoveredSeg(segKey)
                    }}
                    onMouseOut={() => {
                      if (hoveredSeg() === segKey) setHoveredSeg(undefined)
                    }}
                    onMouseUp={(event: MouseEvent) => {
                      event.stopPropagation()
                      void row.onChange(option.value)
                    }}
                  >
                    {selected ? <b>{option.label}</b> : option.label}
                  </text>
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
          <text
            fg={
              rowHovered()
                ? theme.text.feedback.info.base
                : muted
                  ? theme.text.muted
                  : theme.text.base
            }
            wrapMode="none"
            selectable={false}
          >
            {fitSingleLine(row.display, Math.max(8, maxValueCols - 2))}
          </text>
          <text
            fg={rowHovered() ? theme.text.feedback.info.base : theme.text.muted}
            wrapMode="none"
            selectable={false}
          >
            ▾
          </text>
        </box>
      )
    }
    if (row.kind === "stepper") {
      const minusKey = `${row.id}:-`
      const valKey = `${row.id}:val`
      const plusKey = `${row.id}:+`
      const hover = (key: string) => (entering: boolean) => {
        if (entering) setHoveredStep(key)
        else if (hoveredStep() === key) setHoveredStep(undefined)
      }
      return (
        <box flexDirection="row" gap={1} flexShrink={0}>
          <StepperButton
            theme={theme}
            label="◀"
            active={hoveredStep() === minusKey}
            muted={muted}
            onHover={hover(minusKey)}
            onClick={() => { void row.onStep(-1) }}
          />
          <StepperButton
            theme={theme}
            label={row.display}
            active={hoveredStep() === valKey}
            muted={muted}
            onHover={hover(valKey)}
            onClick={() => { startInlineEdit(row); }}
          />
          <StepperButton
            theme={theme}
            label="▶"
            active={hoveredStep() === plusKey}
            muted={muted}
            onHover={hover(plusKey)}
            onClick={() => { void row.onStep(1) }}
          />
          <Show when={row.preview !== undefined && row.preview.length > 0}>
            <text fg={theme.text.muted} wrapMode="none" selectable={false}>
              {row.preview ?? ""}
            </text>
          </Show>
        </box>
      )
    }
    if (row.kind === "text") {
      return (
        <text
          fg={
            rowHovered()
              ? theme.text.feedback.info.base
              : muted
                ? theme.text.muted
                : theme.text.base
          }
          wrapMode="none"
          selectable={false}
        >
          {fitSingleLine(row.display, maxValueCols)}
        </text>
      )
    }
    return (
      <text
        fg={rowHovered() ? theme.text.feedback.info.base : theme.text.muted}
        wrapMode="none"
        selectable={false}
      >
        {row.detail !== undefined ? fitSingleLine(row.detail, maxValueCols) : "›"}
      </text>
    )
  }

  return (
    <box
      flexDirection="column"
      paddingLeft={2}
      paddingRight={2}
      paddingBottom={1}
      gap={1}
      width="100%"
    >
      {/* 顶栏：标题 + 版本/更新徽章 + esc */}
      <box flexDirection="row" justifyContent="space-between" width="100%" gap={2}>
        <text fg={theme.text.base} wrapMode="none" flexShrink={1}>
          <b>{props.title}</b>
        </text>
        <box flexDirection="row" gap={2} flexShrink={0}>
          <Show when={props.updateBadge?.()}>
            {(badge) => (
              <box
                backgroundColor={badgeHovered() ? theme.background.raised.high : theme.background.base}
                onMouseOver={() => {
                  setBadgeHovered(true)
                }}
                onMouseOut={() => {
                  setBadgeHovered(false)
                }}
                onMouseUp={() => {
                  deferSubDialog(() => badge().onTrigger())
                }}
              >
                <text
                  fg={badgeColor(badge().tone, badgeHovered())}
                  wrapMode="none"
                  selectable={false}
                >
                  {badge().label}
                </text>
              </box>
            )}
          </Show>
          <text
            fg={escHovered() ? theme.text.feedback.error.base : theme.text.muted}
            wrapMode="none"
            selectable={false}
            onMouseOver={() => {
              setEscHovered(true)
            }}
            onMouseOut={() => {
              setEscHovered(false)
            }}
            onMouseUp={() => {
              props.context.ui.dialog.clear()
            }}
          >
            esc
          </text>
        </box>
      </box>

      {/* 可选作用域切换栏（如 全局默认 / 当前模型 / + 添加） */}
      <Show when={(props.scopes?.().length ?? 0) > 0}>
        <box flexDirection="row" flexWrap="wrap" gap={1} width="100%">
          <For each={props.scopes?.() ?? []}>
            {(scope) => {
              const hovered = () => hoveredScopeId() === scope.id
              return (
                <box
                  backgroundColor={
                    scope.active || hovered() ? theme.background.raised.high : theme.background.base
                  }
                  paddingLeft={1}
                  paddingRight={1}
                  onMouseOver={() => {
                    setHoveredScopeId(scope.id)
                  }}
                  onMouseOut={() => {
                    if (hoveredScopeId() === scope.id) setHoveredScopeId(undefined)
                  }}
                  onMouseUp={() => {
                    void props.onSelectScope?.(scope.id)
                  }}
                >
                  <text
                    fg={
                      scope.active
                        ? theme.text.base
                        : hovered()
                          ? theme.text.feedback.info.base
                          : theme.text.muted
                    }
                    wrapMode="none"
                    selectable={false}
                  >
                    {scope.active ? <b>{scope.label}</b> : scope.label}
                  </text>
                </box>
              )
            }}
          </For>
          <Show when={props.onAddScope !== undefined}>
            <box
              backgroundColor={
                addScopeHovered() ? theme.background.raised.high : theme.background.base
              }
              paddingLeft={1}
              paddingRight={1}
              onMouseOver={() => {
                setAddScopeHovered(true)
              }}
              onMouseOut={() => {
                setAddScopeHovered(false)
              }}
              onMouseUp={() => {
                const add = props.onAddScope
                if (add !== undefined) deferSubDialog(() => add())
              }}
            >
              <text
                fg={addScopeHovered() ? theme.text.feedback.success.base : theme.text.muted}
                wrapMode="none"
                selectable={false}
              >
                {addScopeHovered() ? <b>+</b> : "+"}
              </text>
            </box>
          </Show>
        </box>
      </Show>

      {/* 内联可搜索选择器覆盖视图 */}
      <Show when={picker()}>
        {(current) => (
          <box flexDirection="column" gap={1} height={bodyHeight()} width="100%">
            <text fg={theme.text.base} wrapMode="none">
              <b>{current().title}</b>
            </text>
            <FocusTextarea
              theme={theme}
              initialValue=""
              placeholder={uiCopy().searchPlaceholder}
              onChange={(text) => {
                setPickerQuery(text)
                setPickerIndex(0)
              }}
            />
            <scrollbox scrollY={true} flexGrow={1} width="100%">
              <For each={filteredPickerOptions()}>
                {(option, idx) => {
                  const active = () => idx() === pickerIndex()
                  const hovered = () => hoveredPickerIdx() === idx()
                  const isCurrent = option.value === current().current
                  const pick = (): void => {
                    setPicker(undefined)
                    void current().onPick(option.value)
                  }
                  return (
                    <box
                      flexDirection="row"
                      justifyContent="space-between"
                      width="100%"
                      height={1}
                      gap={2}
                      backgroundColor={
                        active() || hovered() ? theme.background.raised.high : theme.background.base
                      }
                      onMouseOver={() => {
                        setHoveredPickerIdx(idx())
                      }}
                      onMouseOut={() => {
                        if (hoveredPickerIdx() === idx()) setHoveredPickerIdx(undefined)
                      }}
                      onMouseUp={pick}
                    >
                      <text
                        fg={hovered() ? theme.text.feedback.info.base : theme.text.base}
                        wrapMode="none"
                        selectable={false}
                      >
                        {`${active() ? "▸ " : "  "}${option.label}${isCurrent ? " ●" : ""}`}
                      </text>
                      <Show when={option.detail !== undefined}>
                        <text fg={theme.text.muted} wrapMode="none" selectable={false}>
                          {option.detail ?? ""}
                        </text>
                      </Show>
                    </box>
                  )
                }}
              </For>
            </scrollbox>
          </box>
        )}
      </Show>

      {/* 主体：左导航 + 右配置（宽终端）或 顶 Tab + 下配置（窄终端） */}
      <Show when={picker() === undefined}>
        <box
          flexDirection={isWide() ? "row" : "column"}
          gap={isWide() ? 2 : 1}
          width="100%"
          height={bodyHeight()}
        >
          {/* 导航区 */}
          <box
            flexDirection={isWide() ? "column" : "row"}
            width={isWide() ? NAV_WIDTH : "100%"}
            flexShrink={0}
            gap={isWide() ? 0 : 2}
          >
            <For each={props.tabs()}>
              {(tab) => {
                const selected = () => tab.id === activeTab()?.id
                const hovered = () => hoveredTabId() === tab.id
                return (
                  <box
                    height={1}
                    backgroundColor={
                      selected() || hovered() ? theme.background.raised.high : theme.background.base
                    }
                    onMouseOver={() => {
                      setHoveredTabId(tab.id)
                    }}
                    onMouseOut={() => {
                      if (hoveredTabId() === tab.id) setHoveredTabId(undefined)
                    }}
                    onMouseUp={() => {
                      setTabId(tab.id)
                    }}
                  >
                    <text
                      fg={
                        selected()
                          ? theme.text.base
                          : hovered()
                            ? theme.text.feedback.info.base
                            : theme.text.muted
                      }
                      wrapMode="none"
                      selectable={false}
                    >
                      {selected() ? <b>{`▸ ${tab.label}`}</b> : `  ${tab.label}`}
                    </text>
                  </box>
                )
              }}
            </For>
          </box>

          {/* 右侧配置列表 */}
          <scrollbox
            ref={(el: ScrollBoxRenderable) => {
              listBox = el
            }}
            scrollY={true}
            flexGrow={1}
            width="100%"
          >
            <For each={rows()}>
              {(row, idx) => {
                if (row.kind === "header") {
                  return (
                    <box height={1} marginTop={idx() > 0 ? 1 : 0}>
                      <text fg={theme.text.muted} wrapMode="none" selectable={false}>
                        <b>{`  ${row.label}`}</b>
                      </text>
                    </box>
                  )
                }
                if (row.kind === "note") {
                  return (
                    <box paddingLeft={row.indent === 1 ? 5 : 2}>
                      <text fg={theme.text.muted} wrapMode="word" selectable={false}>
                        {row.text}
                      </text>
                    </box>
                  )
                }
                const active = () => idx() === focusedIndex()
                const hovered = () => hoveredRowId() === row.id
                const muted = row.dimmed === true
                const prefix = treePrefix(row)
                const labelCols =
                  2 + displayWidth(prefix) + displayWidth(row.label) + (row.badge ? 2 : 0)
                const maxValueCols = Math.max(12, listWidth() - labelCols - 4)
                return (
                  <box
                    id={`settings-row-${row.id}`}
                    flexDirection="row"
                    justifyContent="space-between"
                    width="100%"
                    height={1}
                    gap={2}
                    backgroundColor={
                      active() || hovered() ? theme.background.raised.high : theme.background.base
                    }
                    onMouseOver={() => {
                      setHoveredRowId(row.id)
                    }}
                    onMouseOut={() => {
                      if (hoveredRowId() === row.id) setHoveredRowId(undefined)
                    }}
                    onMouseUp={() => {
                      setCursor(idx())
                      activateRow(row)
                    }}
                  >
                    <box flexDirection="row" flexShrink={0}>
                      <text
                        fg={
                          active()
                            ? theme.text.feedback.success.base
                            : hovered()
                              ? theme.text.feedback.info.base
                              : theme.text.muted
                        }
                        wrapMode="none"
                        selectable={false}
                      >
                        {active() ? "▸ " : "  "}
                      </text>
                      <Show when={prefix.length > 0}>
                        <text fg={theme.text.muted} wrapMode="none" selectable={false}>
                          {prefix}
                        </text>
                      </Show>
                      <text
                        fg={muted ? theme.text.muted : theme.text.base}
                        wrapMode="none"
                        selectable={false}
                      >
                        {row.label}
                      </text>
                      <Show when={row.badge !== undefined}>
                        <text
                          fg={
                            row.badge === "overridden"
                              ? theme.text.feedback.warning.base
                              : theme.text.muted
                          }
                          wrapMode="none"
                          selectable={false}
                        >
                          {row.badge === "overridden" ? " *" : " ↳"}
                        </text>
                      </Show>
                    </box>
                    <box flexDirection="row" flexShrink={0}>
                      {renderControl(row, hovered, maxValueCols)}
                    </box>
                  </box>
                )
              }}
            </For>
          </scrollbox>
        </box>
      </Show>

      {/* 原地内联编辑条（不关主窗、不跳光标） */}
      <Show when={editing()}>
        {(current) => (
          <box flexDirection="column" gap={0} width="100%">
            <box flexDirection="row" gap={1} width="100%">
              <text fg={theme.text.base} wrapMode="none" flexShrink={0}>
                <b>{`${current().row.label}:`}</b>
              </text>
              <FocusTextarea
                theme={theme}
                flexGrow={1}
                initialValue={current().row.initialEdit}
                placeholder={current().row.placeholder ?? ""}
                onChange={(text) => {
                  setEditText(text)
                  setEditError(undefined)
                }}
                onRef={(el) => {
                  editArea = el
                }}
              />
            </box>
            <Show when={editError() !== undefined}>
              <text fg={theme.text.feedback.error.base} wrapMode="none" selectable={false}>
                {editError() ?? ""}
              </text>
            </Show>
          </box>
        )}
      </Show>

      {/* 底栏本地化键位提示 */}
      <text fg={theme.text.muted} wrapMode="word" selectable={false}>
        {footerText()}
      </text>
    </box>
  )
}
