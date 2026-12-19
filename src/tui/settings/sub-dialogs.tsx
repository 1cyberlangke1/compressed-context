/**
 * 与 `SettingsPanel` 同源的统一风格子弹窗组件库。
 *
 * 输入：TUI 上下文、标题、选项/输入框/确认文案与本地化底栏提示。
 * 输出：Promise 化的 `showUnifiedSelect`、`showUnifiedPrompt`、`showUnifiedConfirm`、`showUnifiedAlert` 与进度框句柄。
 * 预期：全插件所有二级交互共用同一套顶栏 `esc` 悬停变红、行高亮、单行截断与单次 `onMouseUp` 防闪退交互，不再混用原生旧弹窗。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { TextareaRenderable } from "@opentui/core"
import { createMemo, createSignal, For, Show } from "solid-js"

import { resolveMessages } from "../../i18n/index.ts"
import { displayWidth, fitSingleLine } from "./ui-kit.tsx"

export interface UnifiedSelectOption<V extends string = string> {
  readonly title: string
  readonly value: V
  readonly detail?: string
  readonly description?: string
  readonly tone?: "default" | "add" | "danger"
}

export interface UnifiedSelectOptions<V extends string = string> {
  readonly title: string
  readonly options: readonly UnifiedSelectOption<V>[]
  readonly current?: V
  readonly description?: string
  readonly emptyText?: string
  readonly hint?: string
  readonly placeholder?: string
}

export interface UnifiedPromptOptions {
  readonly title: string
  readonly value?: string
  readonly placeholder?: string
  readonly description?: string
  readonly hint?: string
}

export interface UnifiedConfirmOptions {
  readonly title: string
  readonly message: string
  readonly confirmLabel?: string
  readonly cancelLabel?: string
  readonly danger?: boolean
  readonly hint?: string
}

export interface UnifiedAlertOptions {
  readonly title: string
  readonly message: string
  readonly okLabel?: string
  readonly hint?: string
}

export interface UnifiedProgressHandle {
  readonly update: (line: string) => void
  readonly close: () => void
}

function resolveDialogWidth(context: Context): number {
  const width = context.renderer.width
  return Math.max(44, Math.min(84, width - 4))
}

function DialogHeader(props: {
  readonly context: Context
  readonly title: string
  readonly width: number
  readonly onClose: () => void
}) {
  const [escHovered, setEscHovered] = createSignal(false)
  const theme = () => props.context.theme
  const maxTitleCols = () => Math.max(12, props.width - 10)
  return (
    <box
      flexDirection="row"
      justifyContent="space-between"
      width="100%"
      height={1}
      flexShrink={0}
      paddingLeft={1}
      paddingRight={1}
      gap={2}
    >
      <text fg={theme().text.base} wrapMode="none" selectable={false}>
        <b>{fitSingleLine(props.title, maxTitleCols())}</b>
      </text>
      <text
        flexShrink={0}
        fg={escHovered() ? theme().text.feedback.error.base : theme().text.muted}
        wrapMode="none"
        selectable={false}
        onMouseOver={() => {
          setEscHovered(true)
        }}
        onMouseOut={() => {
          setEscHovered(false)
        }}
        onMouseUp={() => {
          props.onClose()
        }}
      >
        esc
      </text>
    </box>
  )
}

function DialogFooter(props: { readonly context: Context; readonly text: string }) {
  return (
    <box flexDirection="row" width="100%" flexShrink={0} minHeight={1} paddingLeft={1} paddingRight={1}>
      <text fg={props.context.theme.text.muted} wrapMode="word" selectable={false}>
        {props.text}
      </text>
    </box>
  )
}

function applyCompactCentered(context: Context): void {
  context.ui.dialog.set({ size: "medium", centered: true })
}

/** 统一风格选择弹窗：支持键盘上下回车、Esc 取消、鼠标悬停高亮与单击直选。 */
export function showUnifiedSelect<V extends string>(
  context: Context,
  options: UnifiedSelectOptions<V>,
): Promise<V | undefined> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: V | undefined): void => {
      if (settled) return
      settled = true
      setTimeout(() => {
        if (value === undefined) context.ui.dialog.clear()
        resolve(value)
      }, 0)
    }

    const initialIndex = Math.max(
      0,
      options.current !== undefined
        ? options.options.findIndex((item) => item.value === options.current)
        : 0,
    )

    const searchable = options.placeholder !== undefined

    context.ui.dialog.show(() => {
      const [cursor, setCursor] = createSignal(initialIndex)
      const [hoveredIdx, setHoveredIdx] = createSignal<number | undefined>(undefined)
      const [query, setQuery] = createSignal("")
      let searchRef: TextareaRenderable | undefined
      const theme = () => context.theme
      const width = () => resolveDialogWidth(context)

      const filtered = createMemo(() => {
        const needle = query().trim().toLowerCase()
        if (!searchable || needle.length === 0) return options.options
        return options.options.filter(
          (item) =>
            item.title.toLowerCase().includes(needle) ||
            (item.detail?.toLowerCase().includes(needle) ?? false) ||
            (item.description?.toLowerCase().includes(needle) ?? false),
        )
      })

      context.keymap.layer(() => ({
        mode: "modal",
        enabled: !settled,
        priority: 30,
        commands: [
          {
            bind: "up",
            title: "Up",
            group: "Dialog",
            run: () => {
              setCursor((idx) => Math.max(0, idx - 1))
            },
          },
          ...(searchable
            ? []
            : [
                {
                  bind: "k",
                  title: "Up",
                  group: "Dialog",
                  run: () => {
                    setCursor((idx) => Math.max(0, idx - 1))
                  },
                },
              ]),
          {
            bind: "down",
            title: "Down",
            group: "Dialog",
            run: () => {
              setCursor((idx) => Math.min(Math.max(0, filtered().length - 1), idx + 1))
            },
          },
          ...(searchable
            ? []
            : [
                {
                  bind: "j",
                  title: "Down",
                  group: "Dialog",
                  run: () => {
                    setCursor((idx) => Math.min(Math.max(0, filtered().length - 1), idx + 1))
                  },
                },
              ]),
          {
            bind: "enter",
            title: "Select",
            group: "Dialog",
            run: () => {
              const item = filtered()[cursor()]
              if (item !== undefined) finish(item.value)
            },
          },
          {
            bind: "escape",
            title: "Close",
            group: "Dialog",
            run: () => {
              finish(undefined)
            },
          },
        ],
      }))

      const listHeight = () =>
        Math.max(
          1,
          Math.min(
            Math.max(1, filtered().length),
            Math.max(4, context.renderer.height - (searchable ? 12 : 10)),
          ),
        )
      return (
        <box flexDirection="column" gap={1} paddingLeft={1} paddingRight={1} paddingBottom={1} width="100%">
          <DialogHeader
            context={context}
            title={options.title}
            width={width()}
            onClose={() => {
              finish(undefined)
            }}
          />
          <Show when={options.description !== undefined && options.description.length > 0}>
            <box paddingLeft={1} paddingRight={1}>
              <text fg={theme().text.muted} wrapMode="word" selectable={false}>
                {options.description}
              </text>
            </box>
          </Show>
          <Show when={searchable}>
            <box
              flexDirection="row"
              alignItems="center"
              width="100%"
              height={1}
              paddingRight={1}
              gap={1}
              backgroundColor={theme().background.raised.high}
            >
              <text
                flexShrink={0}
                fg={
                  query().length > 0
                    ? theme().text.feedback.info.base
                    : theme().text.muted
                }
                wrapMode="none"
                selectable={false}
              >
                {"▍ ⌕"}
              </text>
              <box flexGrow={1} height={1}>
                <textarea
                  ref={(node: TextareaRenderable) => {
                    searchRef = node
                    setTimeout(() => {
                      if (!node.isDestroyed) node.focus()
                    }, 1)
                  }}
                  height={1}
                  flexGrow={1}
                  wrapMode="none"
                  initialValue={query()}
                  placeholder={options.placeholder ?? ""}
                  placeholderColor={theme().text.muted}
                  textColor={theme().text.formfield.base}
                  focusedTextColor={theme().text.formfield.base}
                  cursorColor={theme().text.base}
                  onContentChange={() => {
                    setQuery(searchRef?.plainText ?? "")
                    setCursor(0)
                  }}
                />
              </box>
              <text
                flexShrink={0}
                fg={
                  filtered().length === 0
                    ? theme().text.feedback.warning.base
                    : theme().text.muted
                }
                wrapMode="none"
                selectable={false}
              >
                {`${String(filtered().length)}/${String(options.options.length)}`}
              </text>
            </box>
          </Show>
          <scrollbox height={listHeight()} width="100%" flexShrink={1}>
            <Show
              when={filtered().length > 0}
              fallback={
                <box width="100%" height={1} paddingLeft={1} paddingRight={1} backgroundColor={theme().background.base}>
                  <text fg={theme().text.muted} wrapMode="none" selectable={false}>
                    {`  ${options.emptyText ?? resolveMessages(undefined).dialog.emptySearch}`}
                  </text>
                </box>
              }
            >
            <For each={filtered()}>
              {(item, idx) => {
                const active = () => idx() === cursor()
                const hovered = () => hoveredIdx() === idx()
                const isAdd = item.tone === "add" || item.title.trimStart().startsWith("+")
                const isDanger = item.tone === "danger"
                const labelCols = 2 + displayWidth(item.title)
                const maxDetailCols = Math.max(8, width() - labelCols - 8)
                return (
                  <box
                    flexDirection="row"
                    justifyContent="space-between"
                    width="100%"
                    height={1}
                    gap={2}
                    paddingLeft={1}
                    paddingRight={1}
                    backgroundColor={
                      active() || hovered()
                        ? theme().background.raised.high
                        : theme().background.base
                    }
                    onMouseOver={() => {
                      setHoveredIdx(idx())
                    }}
                    onMouseOut={() => {
                      if (hoveredIdx() === idx()) setHoveredIdx(undefined)
                    }}
                    onMouseUp={() => {
                      setCursor(idx())
                      finish(item.value)
                    }}
                  >
                    <box flexDirection="row" flexShrink={0}>
                      <text
                        fg={
                          active()
                            ? theme().text.feedback.success.base
                            : hovered()
                              ? theme().text.feedback.info.base
                              : theme().text.muted
                        }
                        wrapMode="none"
                        selectable={false}
                      >
                        {active() ? "▸ " : "  "}
                      </text>
                      <text
                        fg={
                          isDanger
                            ? hovered() || active()
                              ? theme().text.feedback.error.base
                              : theme().text.feedback.warning.base
                            : isAdd
                              ? hovered() || active()
                                ? theme().text.feedback.success.base
                                : theme().text.feedback.info.base
                              : theme().text.base
                        }
                        wrapMode="none"
                        selectable={false}
                      >
                        {item.title}
                      </text>
                    </box>
                    <Show when={item.detail !== undefined && item.detail.length > 0}>
                      <text fg={theme().text.muted} wrapMode="none" selectable={false}>
                        {fitSingleLine(item.detail ?? "", maxDetailCols)}
                      </text>
                    </Show>
                  </box>
                )
              }}
            </For>
            </Show>
          </scrollbox>
          <DialogFooter
            context={context}
            text={options.hint ?? resolveMessages(undefined).dialog.selectHint}
          />
        </box>
      )
    })
    applyCompactCentered(context)
  })
}

/** 统一风格文本输入弹窗：内联 textarea + Enter 保存 / Esc 取消。 */
export function showUnifiedPrompt(
  context: Context,
  options: UnifiedPromptOptions,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: string | undefined): void => {
      if (settled) return
      settled = true
      setTimeout(() => {
        if (value === undefined) context.ui.dialog.clear()
        resolve(value)
      }, 0)
    }

    context.ui.dialog.show(() => {
      const [textValue, setTextValue] = createSignal(options.value ?? "")
      let inputRef: TextareaRenderable | undefined
      const theme = () => context.theme
      const width = () => resolveDialogWidth(context)

      context.keymap.layer(() => ({
        mode: "modal",
        enabled: !settled,
        priority: 30,
        commands: [
          {
            bind: "enter",
            title: "Save",
            group: "Dialog",
            run: () => {
              finish(inputRef?.plainText ?? textValue())
            },
          },
          {
            bind: "escape",
            title: "Cancel",
            group: "Dialog",
            run: () => {
              finish(undefined)
            },
          },
        ],
      }))

      return (
        <box flexDirection="column" gap={1} paddingLeft={1} paddingRight={1} paddingBottom={1} width="100%">
          <DialogHeader
            context={context}
            title={options.title}
            width={width()}
            onClose={() => {
              finish(undefined)
            }}
          />
          <Show when={options.description !== undefined && options.description.length > 0}>
            <box paddingLeft={1} paddingRight={1}>
              <text fg={theme().text.muted} wrapMode="word" selectable={false}>
                {options.description}
              </text>
            </box>
          </Show>
          <box
            flexDirection="row"
            width="100%"
            height={1}
            paddingLeft={1}
            paddingRight={1}
            backgroundColor={theme().background.raised.high}
          >
            <textarea
              ref={(node: TextareaRenderable) => {
                inputRef = node
                setTimeout(() => {
                  if (!node.isDestroyed) node.focus()
                }, 1)
              }}
              height={1}
              flexGrow={1}
              wrapMode="none"
              initialValue={textValue()}
              placeholder={options.placeholder ?? ""}
              placeholderColor={theme().text.muted}
              textColor={theme().text.formfield.base}
              focusedTextColor={theme().text.formfield.base}
              cursorColor={theme().text.base}
              onContentChange={() => {
                setTextValue(inputRef?.plainText ?? "")
              }}
            />
          </box>
          <DialogFooter
            context={context}
            text={options.hint ?? resolveMessages(undefined).dialog.promptHint}
          />
        </box>
      )
    })
    applyCompactCentered(context)
  })
}

/** 统一风格确认弹窗：支持左右切换、回车确认、Esc 取消与按钮悬浮变色。 */
export function showUnifiedConfirm(
  context: Context,
  options: UnifiedConfirmOptions,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      setTimeout(() => {
        if (!value) context.ui.dialog.clear()
        resolve(value)
      }, 0)
    }

    context.ui.dialog.show(() => {
      const [selected, setSelected] = createSignal<"confirm" | "cancel">("cancel")
      const [hovered, setHovered] = createSignal<"confirm" | "cancel" | undefined>(undefined)
      const theme = () => context.theme
      const width = () => resolveDialogWidth(context)

      context.keymap.layer(() => ({
        mode: "modal",
        enabled: !settled,
        priority: 30,
        commands: [
          {
            bind: "left",
            title: "Prev",
            group: "Dialog",
            run: () => {
              setSelected("confirm")
            },
          },
          {
            bind: "right",
            title: "Next",
            group: "Dialog",
            run: () => {
              setSelected("cancel")
            },
          },
          {
            bind: "tab",
            title: "Toggle",
            group: "Dialog",
            run: () => {
              setSelected((cur) => (cur === "confirm" ? "cancel" : "confirm"))
            },
          },
          {
            bind: "enter",
            title: "Confirm",
            group: "Dialog",
            run: () => {
              finish(selected() === "confirm")
            },
          },
          {
            bind: "escape",
            title: "Cancel",
            group: "Dialog",
            run: () => {
              finish(false)
            },
          },
        ],
      }))

      const dialogCopy = resolveMessages(undefined).dialog
      const confirmLabel = options.confirmLabel ?? dialogCopy.ok
      const cancelLabel = options.cancelLabel ?? dialogCopy.cancel
      const confirmAccent = () =>
        options.danger === true
          ? theme().text.feedback.error.base
          : theme().text.feedback.success.base

      return (
        <box flexDirection="column" gap={1} paddingLeft={1} paddingRight={1} paddingBottom={1} width="100%">
          <DialogHeader
            context={context}
            title={options.title}
            width={width()}
            onClose={() => {
              finish(false)
            }}
          />
          <box paddingLeft={1} paddingRight={1}>
            <text fg={theme().text.base} wrapMode="word" selectable={false}>
              {options.message}
            </text>
          </box>
          <box flexDirection="row" gap={2} paddingLeft={1}>
            <box
              paddingLeft={1}
              paddingRight={1}
              backgroundColor={
                selected() === "confirm" || hovered() === "confirm"
                  ? theme().background.raised.high
                  : theme().background.base
              }
              onMouseOver={() => {
                setHovered("confirm")
              }}
              onMouseOut={() => {
                if (hovered() === "confirm") setHovered(undefined)
              }}
              onMouseUp={() => {
                finish(true)
              }}
            >
              <text
                fg={
                  selected() === "confirm" || hovered() === "confirm"
                    ? confirmAccent()
                    : theme().text.base
                }
                wrapMode="none"
                selectable={false}
              >
                {`[ ${confirmLabel} ]`}
              </text>
            </box>
            <box
              paddingLeft={1}
              paddingRight={1}
              backgroundColor={
                selected() === "cancel" || hovered() === "cancel"
                  ? theme().background.raised.high
                  : theme().background.base
              }
              onMouseOver={() => {
                setHovered("cancel")
              }}
              onMouseOut={() => {
                if (hovered() === "cancel") setHovered(undefined)
              }}
              onMouseUp={() => {
                finish(false)
              }}
            >
              <text
                fg={
                  hovered() === "cancel"
                    ? theme().text.feedback.info.base
                    : selected() === "cancel"
                      ? theme().text.base
                      : theme().text.muted
                }
                wrapMode="none"
                selectable={false}
              >
                {`[ ${cancelLabel} ]`}
              </text>
            </box>
          </box>
          <DialogFooter
            context={context}
            text={options.hint ?? resolveMessages(undefined).dialog.confirmHint}
          />
        </box>
      )
    })
    applyCompactCentered(context)
  })
}

/** 统一风格提示框：显示单条消息与可悬浮确认按钮。 */
export function showUnifiedAlert(
  context: Context,
  options: UnifiedAlertOptions,
): Promise<void> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      setTimeout(() => {
        context.ui.dialog.clear()
        resolve()
      }, 0)
    }

    context.ui.dialog.show(() => {
      const [hovered, setHovered] = createSignal(false)
      const theme = () => context.theme
      const width = () => resolveDialogWidth(context)

      context.keymap.layer(() => ({
        mode: "modal",
        enabled: !settled,
        priority: 30,
        commands: [
          { bind: "enter", title: "OK", group: "Dialog", run: finish },
          { bind: "escape", title: "Close", group: "Dialog", run: finish },
        ],
      }))

      return (
        <box flexDirection="column" gap={1} paddingLeft={1} paddingRight={1} paddingBottom={1} width="100%">
          <DialogHeader context={context} title={options.title} width={width()} onClose={finish} />
          <box paddingLeft={1} paddingRight={1}>
            <text fg={theme().text.base} wrapMode="word" selectable={false}>
              {options.message}
            </text>
          </box>
          <box flexDirection="row" paddingLeft={1}>
            <box
              paddingLeft={1}
              paddingRight={1}
              backgroundColor={
                hovered() ? theme().background.raised.high : theme().background.base
              }
              onMouseOver={() => {
                setHovered(true)
              }}
              onMouseOut={() => {
                setHovered(false)
              }}
              onMouseUp={finish}
            >
              <text
                fg={hovered() ? theme().text.feedback.info.base : theme().text.base}
                wrapMode="none"
                selectable={false}
              >
                {`[ ${options.okLabel ?? resolveMessages(undefined).dialog.ok} ]`}
              </text>
            </box>
          </box>
          <DialogFooter context={context} text={options.hint ?? resolveMessages(undefined).dialog.alertHint} />
        </box>
      )
    })
    applyCompactCentered(context)
  })
}

/** 统一风格原地刷新进度框。 */
export function showUnifiedProgress(
  context: Context,
  title: string,
  initial: string,
): UnifiedProgressHandle {
  const [message, setMessage] = createSignal(initial)
  context.ui.dialog.show(() => {
    const width = () => resolveDialogWidth(context)
    return (
      <box flexDirection="column" gap={1} paddingLeft={1} paddingRight={1} paddingBottom={1} width="100%">
        <DialogHeader
          context={context}
          title={title}
          width={width()}
          onClose={() => {
            context.ui.dialog.clear()
          }}
        />
        <box paddingLeft={1} paddingRight={1}>
          <text fg={context.theme.text.muted} wrapMode="word" selectable={false}>
            {message()}
          </text>
        </box>
      </box>
    )
  })
  applyCompactCentered(context)
  return {
    update: (line: string) => {
      setMessage(line)
    },
    close: () => {
      context.ui.dialog.clear()
    },
  }
}
