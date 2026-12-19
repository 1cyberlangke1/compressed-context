/**
 * 通用单窗双栏 TUI 设置面板组件。
 *
 * 输入：TUI 上下文、标题、分页树、可选作用域栏、可选更新徽章与快捷键提示。
 * 输出：响应键盘与鼠标的单窗设置中心（宽终端左栏导航 + 右侧配置；窄终端顶栏 Tab）。
 * 预期：
 *   1. `↑/↓`、`j/k` 移动行，`Tab` / `Shift+Tab` 切分页，`←/→`、`h/l` 步进或切换，
 *      `Space` / `Enter` 原地切换或进入内联编辑，`r` 恢复默认/继承，`esc` 逐层退出；
 *   2. `select` 与 `stepper`/`text` 编辑全部在当前弹窗内原地切换，绝不销毁重开弹窗，
 *      光标永远停留在原行；
 *   3. 父开关关闭时子项自动置灰（`dimmed`），几何符号自解释状态，无需冗余文案。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"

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

/** 宽终端阈值：达到该列数时启用左导航 + 右内容双栏布局。 */
const WIDE_BREAKPOINT = 72
/** 左侧导航栏宽度（列）。 */
const NAV_WIDTH = 16
/** `select` 选项不超过该数量时，允许 `←/→` 直接原地轮换。 */
const INLINE_CYCLE_LIMIT = 6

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
  readonly footerHint?: () => string
  readonly initialTabId?: string
}

/** 输入：树形层级与是否末子项；输出：树形导引前缀。 */
function treePrefix(row: SettingsRow): string {
  if (row.kind === "header" || row.kind === "note" || row.indent !== 1) return ""
  return row.isLastChild === true ? "└─ " : "├─ "
}

/**
 * 输入：设置面板属性。
 * 输出：单窗双栏设置中心 SolidJS 组件。
 */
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

  let listBox: ScrollBoxRenderable | undefined
  let editArea: TextareaRenderable | undefined
  let pickerInput: TextareaRenderable | undefined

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
      // 刚切页时滚动容器尚未挂载，忽略即可。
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
        setEditError("invalid")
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
    void row.onRun()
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

  // 主导航键盘层：无内联编辑、无选择器覆盖时生效。
  props.context.keymap.layer(() => ({
    mode: "modal",
    enabled: editing() === undefined && picker() === undefined,
    priority: 10,
    commands: [
      {
        bind: "up",
        title: "Up",
        group: "Settings",
        run: () => {
          moveCursor(-1)
        },
      },
      {
        bind: "k",
        title: "Up",
        group: "Settings",
        run: () => {
          moveCursor(-1)
        },
      },
      {
        bind: "down",
        title: "Down",
        group: "Settings",
        run: () => {
          moveCursor(1)
        },
      },
      {
        bind: "j",
        title: "Down",
        group: "Settings",
        run: () => {
          moveCursor(1)
        },
      },
      {
        bind: "left",
        title: "Adjust -",
        group: "Settings",
        run: () => {
          const row = focusedRow()
          if (row !== undefined) adjustRow(row, -1)
        },
      },
      {
        bind: "h",
        title: "Adjust -",
        group: "Settings",
        run: () => {
          const row = focusedRow()
          if (row !== undefined) adjustRow(row, -1)
        },
      },
      {
        bind: "right",
        title: "Adjust +",
        group: "Settings",
        run: () => {
          const row = focusedRow()
          if (row !== undefined) adjustRow(row, 1)
        },
      },
      {
        bind: "l",
        title: "Adjust +",
        group: "Settings",
        run: () => {
          const row = focusedRow()
          if (row !== undefined) adjustRow(row, 1)
        },
      },
      {
        bind: "space",
        title: "Toggle",
        group: "Settings",
        run: () => {
          const row = focusedRow()
          if (row !== undefined) activateRow(row)
        },
      },
      {
        bind: "enter",
        title: "Activate",
        group: "Settings",
        run: () => {
          const row = focusedRow()
          if (row !== undefined) activateRow(row)
        },
      },
      {
        bind: "tab",
        title: "Next tab",
        group: "Settings",
        run: () => {
          switchTab(1)
        },
      },
      {
        bind: "shift+tab",
        title: "Prev tab",
        group: "Settings",
        run: () => {
          switchTab(-1)
        },
      },
      {
        bind: "r",
        title: "Reset",
        group: "Settings",
        run: () => {
          const row = focusedRow()
          if (row !== undefined && row.kind !== "header" && row.kind !== "note" && row.onReset !== undefined) {
            void row.onReset()
          }
        },
      },
      {
        bind: "[",
        title: "Prev scope",
        group: "Settings",
        run: () => {
          void props.onCycleScope?.(-1)
        },
      },
      {
        bind: "]",
        title: "Next scope",
        group: "Settings",
        run: () => {
          void props.onCycleScope?.(1)
        },
      },
      {
        bind: "u",
        title: "Update",
        group: "Settings",
        run: () => {
          const badge = props.updateBadge?.()
          if (badge !== undefined) void badge.onTrigger()
        },
      },
      {
        bind: "escape",
        title: "Close",
        group: "Settings",
        run: () => {
          props.context.ui.dialog.clear()
        },
      },
    ],
  }))

  // 内联编辑键盘层：Enter 提交、Esc 取消回原行。
  props.context.keymap.layer(() => ({
    mode: "modal",
    enabled: editing() !== undefined,
    priority: 20,
    commands: [
      { bind: "enter", title: "Commit", group: "Settings", run: commitInlineEdit },
      {
        bind: "escape",
        title: "Cancel edit",
        group: "Settings",
        run: () => {
          setEditing(undefined)
          setEditError(undefined)
        },
      },
    ],
  }))

  // 内联选择器键盘层：支持搜索、上下选、Enter 确认、Esc 返回原页原行。
  props.context.keymap.layer(() => ({
    mode: "modal",
    enabled: picker() !== undefined,
    priority: 20,
    commands: [
      {
        bind: "up",
        title: "Picker up",
        group: "Settings",
        run: () => {
          setPickerIndex((idx) => Math.max(0, idx - 1))
        },
      },
      {
        bind: "down",
        title: "Picker down",
        group: "Settings",
        run: () => {
          const max = Math.max(0, filteredPickerOptions().length - 1)
          setPickerIndex((idx) => Math.min(max, idx + 1))
        },
      },
      {
        bind: "enter",
        title: "Picker select",
        group: "Settings",
        run: () => {
          const current = picker()
          const chosen = filteredPickerOptions()[pickerIndex()]
          if (current === undefined || chosen === undefined) return
          setPicker(undefined)
          void current.onPick(chosen.value)
        },
      },
      {
        bind: "escape",
        title: "Picker close",
        group: "Settings",
        run: () => {
          setPicker(undefined)
        },
      },
    ],
  }))

  const isWide = createMemo(() => {
    const width = props.context.renderer.width
    return !Number.isFinite(width) || width <= 0 || width >= WIDE_BREAKPOINT
  })

  const bodyHeight = createMemo(() => {
    const height = props.context.renderer.height
    if (!Number.isFinite(height) || height <= 0) return 18
    return Math.max(8, Math.min(24, height - 10))
  })

  const badgeColor = (tone: HeaderUpdateBadge["tone"]) => {
    if (tone === "warning") return theme.text.feedback.warning.base
    if (tone === "error") return theme.text.feedback.error.base
    return theme.text.muted
  }

  const renderControl = (row: Exclude<SettingsRow, { readonly kind: "header" | "note" }>) => {
    const muted = row.dimmed === true
    if (row.kind === "toggle") {
      return (
        <text
          fg={
            row.value
              ? muted
                ? theme.text.muted
                : theme.text.feedback.success.base
              : theme.text.muted
          }
          selectable={false}
        >
          {row.value ? "[●]" : "[○]"}
        </text>
      )
    }
    if (row.kind === "segment") {
      return (
        <box flexDirection="row" gap={1}>
          <For each={row.options}>
            {(option, idx) => {
              const selected = option.value === row.value
              return (
                <>
                  <Show when={idx() > 0}>
                    <text fg={theme.text.muted} selectable={false}>
                      │
                    </text>
                  </Show>
                  <text
                    fg={selected && !muted ? theme.text.base : theme.text.muted}
                    selectable={false}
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
        <text fg={muted ? theme.text.muted : theme.text.base} selectable={false}>
          {`${row.display} ▾`}
        </text>
      )
    }
    if (row.kind === "stepper") {
      return (
        <box flexDirection="row" gap={1}>
          <text fg={muted ? theme.text.muted : theme.text.base} selectable={false}>
            {`◀ ${row.display} ▶`}
          </text>
          <Show when={row.preview !== undefined && row.preview.length > 0}>
            <text fg={theme.text.muted} selectable={false}>
              {row.preview ?? ""}
            </text>
          </Show>
        </box>
      )
    }
    if (row.kind === "text") {
      return (
        <text fg={muted ? theme.text.muted : theme.text.base} selectable={false}>
          {row.display}
        </text>
      )
    }
    return (
      <text fg={theme.text.muted} selectable={false}>
        {row.detail ?? "▸"}
      </text>
    )
  }

  return (
    <box paddingLeft={3} paddingRight={3} paddingBottom={1} gap={1} width="100%">
      {/* 顶栏：标题 + 版本/更新徽章 + esc */}
      <box flexDirection="row" justifyContent="space-between" gap={1}>
        <text fg={theme.text.base}>
          <b>{props.title}</b>
        </text>
        <box flexDirection="row" gap={2}>
          <Show when={props.updateBadge?.()}>
            {(badge) => (
              <text
                fg={badgeColor(badge().tone)}
                selectable={false}
                onMouseUp={() => {
                  void badge().onTrigger()
                }}
              >
                {badge().label}
              </text>
            )}
          </Show>
          <text
            fg={escHovered() ? theme.text.feedback.error.base : theme.text.muted}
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
        <box flexDirection="row" flexWrap="wrap" gap={1}>
          <For each={props.scopes?.() ?? []}>
            {(scope) => (
              <box
                backgroundColor={
                  scope.active ? theme.background.raised.high : theme.background.base
                }
                paddingLeft={1}
                paddingRight={1}
                onMouseDown={() => {
                  void props.onSelectScope?.(scope.id)
                }}
              >
                <text fg={scope.active ? theme.text.base : theme.text.muted} selectable={false}>
                  {scope.active ? <b>{scope.label}</b> : scope.label}
                </text>
              </box>
            )}
          </For>
          <Show when={props.onAddScope !== undefined}>
            <text
              fg={theme.text.muted}
              selectable={false}
              onMouseDown={() => {
                void props.onAddScope?.()
              }}
            >
              {" + "}
            </text>
          </Show>
        </box>
      </Show>

      {/* 内联可搜索选择器覆盖视图 */}
      <Show when={picker()}>
        {(current) => (
          <box flexDirection="column" gap={1} height={bodyHeight()}>
            <text fg={theme.text.base}>
              <b>{current().title}</b>
            </text>
            <textarea
              height={1}
              wrapMode="none"
              initialValue=""
              placeholder="/"
              placeholderColor={theme.text.muted}
              textColor={theme.text.formfield.base}
              focusedTextColor={theme.text.formfield.base}
              cursorColor={theme.text.base}
              onContentChange={() => {
                setPickerQuery(pickerInput?.plainText ?? "")
                setPickerIndex(0)
              }}
              ref={(el: TextareaRenderable) => {
                pickerInput = el
                setTimeout(() => {
                  if (!el.isDestroyed) el.focus()
                }, 1)
              }}
            />
            <scrollbox scrollY={true} flexGrow={1} width="100%">
              <For each={filteredPickerOptions()}>
                {(option, idx) => {
                  const active = () => idx() === pickerIndex()
                  const isCurrent = option.value === current().current
                  const pick = (): void => {
                    setPicker(undefined)
                    void current().onPick(option.value)
                  }
                  return (
                    <box
                      flexDirection="row"
                      justifyContent="space-between"
                      height={1}
                      gap={1}
                      backgroundColor={
                        active() ? theme.background.raised.high : theme.background.base
                      }
                      onMouseDown={pick}
                    >
                      <text fg={theme.text.base} selectable={false} onMouseDown={pick}>
                        {`${active() ? "▸ " : "  "}${option.label}${isCurrent ? " ●" : ""}`}
                      </text>
                      <Show when={option.detail !== undefined}>
                        <text fg={theme.text.muted} selectable={false} onMouseDown={pick}>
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
                const choose = (): void => {
                  setTabId(tab.id)
                }
                return (
                  <box
                    height={1}
                    backgroundColor={
                      selected() ? theme.background.raised.high : theme.background.base
                    }
                    onMouseDown={choose}
                  >
                    <text
                      fg={selected() ? theme.text.base : theme.text.muted}
                      selectable={false}
                      onMouseDown={choose}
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
                      <text fg={theme.text.muted} selectable={false}>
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
                const muted = row.dimmed === true
                const prefix = treePrefix(row)
                const click = (): void => {
                  setCursor(idx())
                  activateRow(row)
                }
                return (
                  <box
                    id={`settings-row-${row.id}`}
                    flexDirection="row"
                    justifyContent="space-between"
                    height={1}
                    gap={1}
                    backgroundColor={
                      active() ? theme.background.raised.high : theme.background.base
                    }
                    onMouseDown={click}
                  >
                    <box flexDirection="row" flexShrink={1}>
                      <text
                        fg={active() ? theme.text.feedback.success.base : theme.text.muted}
                        selectable={false}
                        onMouseDown={click}
                      >
                        {active() ? "▸ " : "  "}
                      </text>
                      <Show when={prefix.length > 0}>
                        <text fg={theme.text.muted} selectable={false} onMouseDown={click}>
                          {prefix}
                        </text>
                      </Show>
                      <text
                        fg={muted ? theme.text.muted : theme.text.base}
                        selectable={false}
                        onMouseDown={click}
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
                          selectable={false}
                          onMouseDown={click}
                        >
                          {row.badge === "overridden" ? " *" : " ↳"}
                        </text>
                      </Show>
                    </box>
                    <box flexDirection="row" flexShrink={0}>
                      {renderControl(row)}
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
          <box flexDirection="column" gap={0}>
            <box flexDirection="row" gap={1}>
              <text fg={theme.text.base}>
                <b>{`${current().row.label}:`}</b>
              </text>
              <textarea
                height={1}
                flexGrow={1}
                wrapMode="none"
                initialValue={current().row.initialEdit}
                placeholder={current().row.placeholder ?? ""}
                placeholderColor={theme.text.muted}
                textColor={theme.text.formfield.base}
                focusedTextColor={theme.text.formfield.base}
                cursorColor={theme.text.base}
                onContentChange={() => {
                  setEditText(editArea?.plainText ?? "")
                  setEditError(undefined)
                }}
                ref={(el: TextareaRenderable) => {
                  editArea = el
                  setTimeout(() => {
                    if (!el.isDestroyed) el.focus()
                  }, 1)
                }}
              />
            </box>
            <Show when={editError() !== undefined}>
              <text fg={theme.text.feedback.error.base}>{editError() ?? ""}</text>
            </Show>
          </box>
        )}
      </Show>

      {/* 底栏极简键位提示 */}
      <text fg={theme.text.muted}>
        {props.footerHint?.() ??
          "↑↓  ←→  space/enter  tab  r reset  esc"}
      </text>
    </box>
  )
}
