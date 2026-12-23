/**
 * 通用单窗双栏 TUI 设置面板组件。
 *
 * 输入：TUI 上下文、标题、分页树、可选作用域栏、可选更新徽章与本地化文案。
 * 输出：单窗双栏 SolidJS 设置中心（严格单行防折行、全控件含 + 号悬浮变色、延迟子弹窗防闪退、全量 i18n）。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"

import { resolveMessages } from "../../i18n/index.ts"
import { resolveDialogWidth } from "./dialog-shell.tsx"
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
import {
  SettingsInlineEditBar,
  SettingsPickerOverlay,
  SettingsScopeBar,
  type InlineEditState,
  type PickerState,
} from "./ui-kit-controls.tsx"
import { SettingsHeader, SettingsRowList, SettingsTabNav } from "./ui-kit-layout.tsx"
import { displayWidth } from "./ui-kit-primitives.tsx"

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

export interface SettingsPanelProps {
  readonly context: Context
  readonly title: string | (() => string)
  readonly tabs: () => readonly SettingsTab[]
  readonly scopes?: () => readonly ScopeChip[]
  readonly onSelectScope?: (scopeId: string) => void | Promise<void>
  readonly onCycleScope?: (delta: -1 | 1) => void | Promise<void>
  readonly onAddScope?: () => void | Promise<void>
  readonly updateBadge?: () => HeaderUpdateBadge | undefined
  readonly uiCopy: () => SettingsUiCopy
  readonly locale?: () => string | undefined
}

export function SettingsPanel(props: SettingsPanelProps) {
  const theme = props.context.theme
  const [tabId, setTabId] = createSignal<string>(props.tabs()[0]?.id ?? "")
  const [cursorByTab, setCursorByTab] = createSignal<Readonly<Record<string, number>>>({})
  const [focusZone, setFocusZone] = createSignal<"rows" | "scopes">("rows")
  const [scopeCursor, setScopeCursor] = createSignal<number>(0)
  const [editing, setEditing] = createSignal<InlineEditState | undefined>(undefined)
  const [editText, setEditText] = createSignal<string>("")
  const [editError, setEditError] = createSignal<string | undefined>(undefined)
  const [picker, setPicker] = createSignal<PickerState | undefined>(undefined)
  const [pickerQuery, setPickerQuery] = createSignal<string>("")
  const [pickerIndex, setPickerIndex] = createSignal<number>(0)

  let listBox: ScrollBoxRenderable | undefined
  let editArea: TextareaRenderable | undefined
  let subDialogPending = false
  let subDialogTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  onCleanup(() => {
    disposed = true
    if (subDialogTimer !== undefined) {
      clearTimeout(subDialogTimer)
      subDialogTimer = undefined
      subDialogPending = false
    }
  })

  const uiCopy = createMemo<SettingsUiCopy>(() => props.uiCopy())

  const deferSubDialog = (task: () => void | Promise<void>): void => {
    if (subDialogPending || disposed) return
    subDialogPending = true
    subDialogTimer = setTimeout(() => {
      subDialogTimer = undefined
      if (disposed) {
        subDialogPending = false
        return
      }
      void Promise.resolve(task())
        .catch(() => undefined)
        .finally(() => {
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

  const scopeItemCount = createMemo<number>(() => {
    const count = props.scopes?.().length ?? 0
    if (count === 0) return 0
    return count + (props.onAddScope !== undefined ? 1 : 0)
  })

  const enterScopeBar = (): void => {
    const list = props.scopes?.() ?? []
    if (list.length === 0) return
    const activeIdx = list.findIndex((item) => item.active)
    setScopeCursor(activeIdx >= 0 ? activeIdx : 0)
    setFocusZone("scopes")
  }

  const moveScopeCursor = (delta: -1 | 1): void => {
    const total = scopeItemCount()
    if (total <= 0) return
    const nextIdx = (scopeCursor() + delta + total) % total
    setScopeCursor(nextIdx)
    const chip = props.scopes?.()[nextIdx]
    if (chip !== undefined) {
      dismissTransient()
      void props.onSelectScope?.(chip.id)
    }
  }

  const activateScopeItem = (): void => {
    const list = props.scopes?.() ?? []
    const idx = scopeCursor()
    if (idx === list.length && props.onAddScope !== undefined) {
      const add = props.onAddScope
      deferSubDialog(() => add())
      return
    }
    const chip = list[idx]
    if (chip !== undefined) {
      dismissTransient()
      void props.onSelectScope?.(chip.id)
    }
    setFocusZone("rows")
  }

  const moveCursor = (delta: -1 | 1): void => {
    if (focusZone() === "scopes") {
      if (delta > 0) setFocusZone("rows")
      return
    }
    if (delta < 0 && scopeItemCount() > 0) {
      const firstFocusable = rows().findIndex(isFocusableRow)
      if (firstFocusable >= 0 && focusedIndex() <= firstFocusable) {
        enterScopeBar()
        return
      }
    }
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
    setPickerIndex(Math.max(0, state.options.findIndex((opt) => opt.value === state.current)))
  }

  const startInlineEdit = (row: StepperRow | TextRow): void => {
    setEditText(row.initialEdit)
    setEditError(undefined)
    setEditing(row.kind === "stepper" ? { kind: "stepper", row } : { kind: "text", row })
  }

  const closeEdit = (): void => {
    editArea = undefined
    setEditing(undefined)
    setEditError(undefined)
  }

  const dismissTransient = (): void => {
    closeEdit()
    setPicker(undefined)
  }

  const cycleRow = (
    row: Extract<SettingsRow, { readonly kind: "segment" | "select" }>,
    delta: -1 | 1,
  ): void => {
    const next = cycleValue(row.options, row.value, delta)
    if (next !== undefined) void row.onChange(next)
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
      closeEdit()
      void current.row.onCommit(parsed)
      return
    }
    const err = current.row.validate?.(raw)
    if (err !== undefined) {
      setEditError(err)
      return
    }
    closeEdit()
    void current.row.onCommit(raw)
  }

  const activateRow = (row: SettingsRow): void => {
    if (row.kind === "header" || row.kind === "note") return
    if (row.kind === "toggle") { void row.onToggle(); return }
    if (row.kind === "segment") { cycleRow(row, 1); return }
    if (row.kind === "select") {
      openPicker({ title: row.label, current: row.value, options: row.options, onPick: (v) => row.onChange(v) })
      return
    }
    if (row.kind === "stepper" || row.kind === "text") { startInlineEdit(row); return }
    deferSubDialog(() => row.onRun())
  }

  const adjustRow = (row: SettingsRow, delta: -1 | 1): void => {
    if (row.kind === "toggle") { void row.onToggle(); return }
    if (row.kind === "segment" || (row.kind === "select" && row.options.length <= INLINE_CYCLE_LIMIT)) {
      cycleRow(row, delta)
      return
    }
    if (row.kind === "stepper") void row.onStep(delta)
  }

  const withFocused = (fn: (row: SettingsRow) => void) => () => {
    const row = focusedRow()
    if (row !== undefined) fn(row)
  }

  const handleHorizontal = (delta: -1 | 1): void => {
    if (focusZone() === "scopes") {
      moveScopeCursor(delta)
      return
    }
    const row = focusedRow()
    if (row !== undefined) adjustRow(row, delta)
  }

  const handleActivate = (): void => {
    if (focusZone() === "scopes") {
      activateScopeItem()
      return
    }
    const row = focusedRow()
    if (row !== undefined) activateRow(row)
  }

  props.context.keymap.layer(() => {
    const km = resolveMessages(props.locale?.()).settings.keymap
    return {
    mode: "modal",
    enabled: editing() === undefined && picker() === undefined,
    priority: 10,
    commands: bindCommands(
      [
        ["up", () => { moveCursor(-1) }, { title: km.up }],
        ["k", () => { moveCursor(-1) }, { title: km.up }],
        ["down", () => { moveCursor(1) }, { title: km.down }],
        ["j", () => { moveCursor(1) }, { title: km.down }],
        ["left", () => { handleHorizontal(-1) }, { title: km.adjustDown }],
        ["h", () => { handleHorizontal(-1) }, { title: km.adjustDown }],
        ["right", () => { handleHorizontal(1) }, { title: km.adjustUp }],
        ["l", () => { handleHorizontal(1) }, { title: km.adjustUp }],
        ["space", handleActivate, { title: km.toggle }],
        ["enter", handleActivate, { title: km.activate }],
        ["r", withFocused((row) => { if (focusZone() === "rows" && row.kind !== "header" && row.kind !== "note") void row.onReset?.() }), { title: km.reset }],
        ["tab", () => { setFocusZone("rows"); switchTab(1) }, { title: km.nextTab }],
        ["shift+tab", () => { setFocusZone("rows"); switchTab(-1) }, { title: km.prevTab }],
        ["[", () => { void props.onCycleScope?.(-1) }, { title: km.prevScope }],
        ["]", () => { void props.onCycleScope?.(1) }, { title: km.nextScope }],
        ["+", () => { const add = props.onAddScope; if (add !== undefined) deferSubDialog(() => add()) }, { title: km.nextScope }],
        ["u", () => { const b = props.updateBadge?.(); if (b !== undefined) deferSubDialog(() => b.onTrigger()) }, { title: km.update }],
        ["escape", () => { props.context.ui.dialog.clear() }, { title: km.close }],
      ],
      { group: km.group },
    ),
    }
  })

  props.context.keymap.layer(() => {
    const km = resolveMessages(props.locale?.()).settings.keymap
    return {
      mode: "modal",
      enabled: editing() !== undefined,
      priority: 20,
      commands: bindCommands(
        [
          ["enter", commitInlineEdit, { title: km.commit }],
          ["escape", closeEdit, { title: km.cancelEdit }],
        ],
        { group: km.group },
      ),
    }
  })

  props.context.keymap.layer(() => {
    const km = resolveMessages(props.locale?.()).settings.keymap
    return {
      mode: "modal",
      enabled: picker() !== undefined,
      priority: 20,
      commands: bindCommands(
        [
          ["up", () => setPickerIndex((idx) => Math.max(0, idx - 1)), { title: km.pickerUp }],
          ["down", () => { setPickerIndex((idx) => Math.min(Math.max(0, filteredPickerOptions().length - 1), idx + 1)) }, { title: km.pickerDown }],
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
          ["escape", () => { setPicker(undefined) }, { title: km.pickerClose }],
        ],
        { group: km.group },
      ),
    }
  })

  const isWide = createMemo(() => {
    const width = props.context.renderer.width
    return !Number.isFinite(width) || width <= 0 || width >= WIDE_BREAKPOINT
  })

  const isCompact = createMemo(() => {
    const rawWidth = props.context.renderer.width
    return Number.isFinite(rawWidth) && rawWidth > 0 && rawWidth < 50
  })

  const listWidth = createMemo(() => {
    const dialogWidth = resolveDialogWidth(props.context)
    return isWide()
      ? Math.max(1, Math.min(dialogWidth, Math.max(20, dialogWidth - NAV_WIDTH - 8)))
      : Math.max(1, dialogWidth - (isCompact() ? 2 : 6))
  })

  const bodyHeight = createMemo(() => {
    const height = props.context.renderer.height
    if (!Number.isFinite(height) || height <= 0) return 18
    return Math.max(8, Math.min(24, height - 10))
  })

  const footerText = createMemo(() => {
    if (picker() !== undefined) return uiCopy().footerHintPicker
    if (editing() !== undefined) return uiCopy().footerHintEditing
    return uiCopy().footerHint
  })

  return (
    <box
      flexDirection="column"
      paddingLeft={isCompact() ? 1 : 2}
      paddingRight={isCompact() ? 1 : 2}
      paddingBottom={1}
      gap={1}
      width="100%"
    >
      <SettingsHeader
        theme={theme}
        title={props.title}
        updateBadge={() => props.updateBadge?.()}
        onTriggerBadge={(badge) => { deferSubDialog(() => badge.onTrigger()) }}
        onClose={() => { props.context.ui.dialog.clear() }}
      />

      <Show when={(props.scopes?.().length ?? 0) > 0}>
        <SettingsScopeBar
          theme={theme}
          scopes={props.scopes?.() ?? []}
          focusedIndex={() => (focusZone() === "scopes" ? scopeCursor() : undefined)}
          onSelectScope={(id) => {
            dismissTransient()
            setFocusZone("rows")
            void props.onSelectScope?.(id)
          }}
          onAddScope={props.onAddScope}
          deferSubDialog={deferSubDialog}
        />
      </Show>

      <Show when={picker()}>
        {(current) => (
          <SettingsPickerOverlay
            theme={theme}
            picker={current()}
            options={filteredPickerOptions()}
            activeIndex={pickerIndex()}
            height={bodyHeight()}
            searchPlaceholder={uiCopy().searchPlaceholder}
            onQueryChange={(text) => { setPickerQuery(text); setPickerIndex(0) }}
            onPick={(option) => { setPicker(undefined); void current().onPick(option.value) }}
          />
        )}
      </Show>

      <Show when={picker() === undefined}>
        <box flexDirection={isWide() ? "row" : "column"} gap={isWide() ? 2 : 1} width="100%" height={bodyHeight()}>
          <SettingsTabNav
            theme={theme}
            tabs={props.tabs()}
            activeTabId={() => activeTab()?.id}
            isWide={isWide}
            navWidth={NAV_WIDTH}
            onSelectTab={(id) => {
              dismissTransient()
              setTabId(id)
            }}
          />
          <SettingsRowList
            theme={theme}
            rows={rows()}
            focusedIndex={() => (focusZone() === "scopes" ? -1 : focusedIndex())}
            listWidth={listWidth}
            onRef={(el) => { listBox = el }}
            onActivateRow={(index, row) => { setFocusZone("rows"); setCursor(index); activateRow(row) }}
            onStartInlineEdit={startInlineEdit}
          />
        </box>
      </Show>

      <Show when={editing()} keyed>
        {(current) => (
          <SettingsInlineEditBar
            theme={theme}
            editing={current}
            error={editError()}
            onChange={(text) => { setEditText(text); setEditError(undefined) }}
            onRef={(el) => { editArea = el }}
          />
        )}
      </Show>

      <text fg={theme.text.muted} wrapMode="word" selectable={false}>
        {footerText()}
      </text>
    </box>
  )
}
