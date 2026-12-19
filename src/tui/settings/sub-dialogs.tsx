/**
 * 与 `SettingsPanel` 同源的统一风格子弹窗组件库。
 *
 * 输入：TUI 上下文、标题、选项/确认文案与本地化底栏提示。
 * 输出：Promise 化的 `showUnifiedSelect`、`showUnifiedConfirm`、`showUnifiedAlert` 与进度框句柄。
 * 预期：全插件所有二级交互共用同一套顶栏 `esc` 悬停变红、行高亮、单行截断与单次 `onMouseUp` 防闪退交互，不再混用原生旧弹窗。
 */

import type { Context } from "@opencode/plugin/tui/context"
import { createMemo, createSignal, For, Show, type JSX } from "solid-js"

import { resolveMessages } from "../../i18n/index.ts"
import { bindCommands } from "../keymap.ts"
import { displayWidth, fitSingleLine, FocusTextarea } from "./ui-kit.tsx"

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

function DialogButton(props: {
  readonly theme: Context["theme"]
  readonly label: string
  readonly highlighted: boolean
  readonly fg: Context["theme"]["text"]["base"]
  readonly onHover: (entering: boolean) => void
  readonly onClick: () => void
}) {
  return (
    <box
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={
        props.highlighted ? props.theme.background.raised.high : props.theme.background.base
      }
      onMouseOver={() => {
        props.onHover(true)
      }}
      onMouseOut={() => {
        props.onHover(false)
      }}
      onMouseUp={props.onClick}
    >
      <text fg={props.fg} wrapMode="none" selectable={false}>
        {`[ ${props.label} ]`}
      </text>
    </box>
  )
}

function applyCompactCentered(context: Context): void {
  context.ui.dialog.set({ size: "medium", centered: true })
}

/** 统一 Promise 化弹窗生命周期：防止双回调闪退，并在关闭时按条件清理宿主弹窗栈。 */
function runUnifiedDialog<T>(
  context: Context,
  clearOn: (value: T) => boolean,
  render: (api: { readonly finish: (value: T) => void; readonly isSettled: () => boolean }) => JSX.Element,
): Promise<T> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: T): void => {
      if (settled) return
      settled = true
      setTimeout(() => {
        if (clearOn(value)) context.ui.dialog.clear()
        resolve(value)
      }, 0)
    }
    context.ui.dialog.show(() => render({ finish, isSettled: () => settled }))
    applyCompactCentered(context)
  })
}

/** 统一风格选择弹窗：支持键盘上下回车、Esc 取消、鼠标悬停高亮与单击直选。 */
export function showUnifiedSelect<V extends string>(
  context: Context,
  options: UnifiedSelectOptions<V>,
): Promise<V | undefined> {
  const initialIndex = Math.max(
    0,
    options.current !== undefined
      ? options.options.findIndex((item) => item.value === options.current)
      : 0,
  )
  const searchable = options.placeholder !== undefined

  return runUnifiedDialog<V | undefined>(
    context,
    (value) => value === undefined,
    ({ finish, isSettled }) => {
      const [cursor, setCursor] = createSignal(initialIndex)
      const [hoveredIdx, setHoveredIdx] = createSignal<number | undefined>(undefined)
      const [query, setQuery] = createSignal("")
      const theme = () => context.theme
      const width = () => resolveDialogWidth(context)
      const dialogCopy = resolveMessages(undefined).dialog
      const km = dialogCopy.keymap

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

      const moveUp = (): void => {
        setCursor((idx) => Math.max(0, idx - 1))
      }
      const moveDown = (): void => {
        setCursor((idx) => Math.min(Math.max(0, filtered().length - 1), idx + 1))
      }

      context.keymap.layer(() => ({
        mode: "modal",
        enabled: !isSettled(),
        priority: 30,
        commands: bindCommands(
          [
            ["up", moveUp, { title: km.up }],
            ...(searchable ? [] : ([["k", moveUp, { title: km.up }]] as const)),
            ["down", moveDown, { title: km.down }],
            ...(searchable ? [] : ([["j", moveDown, { title: km.down }]] as const)),
            [
              "enter",
              () => {
                const item = filtered()[cursor()]
                if (item !== undefined) finish(item.value)
              },
              { title: km.select },
            ],
            ["escape", () => { finish(undefined); }, { title: km.close }],
          ],
          { group: km.group },
        ),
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
                fg={query().length > 0 ? theme().text.feedback.info.base : theme().text.muted}
                wrapMode="none"
                selectable={false}
              >
                {"▍ ⌕"}
              </text>
              <box flexGrow={1} height={1}>
                <FocusTextarea
                  theme={theme()}
                  flexGrow={1}
                  initialValue={query()}
                  placeholder={options.placeholder ?? ""}
                  onChange={(text) => {
                    setQuery(text)
                    setCursor(0)
                  }}
                />
              </box>
              <text
                flexShrink={0}
                fg={filtered().length === 0 ? theme().text.feedback.warning.base : theme().text.muted}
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
                    {`  ${options.emptyText ?? dialogCopy.emptySearch}`}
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
                        active() || hovered() ? theme().background.raised.high : theme().background.base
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
          <DialogFooter context={context} text={options.hint ?? dialogCopy.selectHint} />
        </box>
      )
    },
  )
}

/** 统一风格确认弹窗：支持左右切换、回车确认、Esc 取消与按钮悬浮变色。 */
export function showUnifiedConfirm(
  context: Context,
  options: UnifiedConfirmOptions,
): Promise<boolean> {
  return runUnifiedDialog<boolean>(
    context,
    (value) => !value,
    ({ finish, isSettled }) => {
      const [selected, setSelected] = createSignal<"confirm" | "cancel">("cancel")
      const [hovered, setHovered] = createSignal<"confirm" | "cancel" | undefined>(undefined)
      const theme = () => context.theme
      const width = () => resolveDialogWidth(context)
      const dialogCopy = resolveMessages(undefined).dialog
      const km = dialogCopy.keymap

      context.keymap.layer(() => ({
        mode: "modal",
        enabled: !isSettled(),
        priority: 30,
        commands: bindCommands(
          [
            ["left", () => setSelected("confirm"), { title: km.prev }],
            ["right", () => setSelected("cancel"), { title: km.next }],
            ["tab", () => setSelected((cur) => (cur === "confirm" ? "cancel" : "confirm")), { title: km.toggle }],
            ["enter", () => { finish(selected() === "confirm"); }, { title: km.confirm }],
            ["escape", () => { finish(false); }, { title: km.cancel }],
          ],
          { group: km.group },
        ),
      }))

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
            <DialogButton
              theme={theme()}
              label={options.confirmLabel ?? dialogCopy.ok}
              highlighted={selected() === "confirm" || hovered() === "confirm"}
              fg={selected() === "confirm" || hovered() === "confirm" ? confirmAccent() : theme().text.base}
              onHover={(entering) => {
                if (entering) setHovered("confirm")
                else if (hovered() === "confirm") setHovered(undefined)
              }}
              onClick={() => { finish(true); }}
            />
            <DialogButton
              theme={theme()}
              label={options.cancelLabel ?? dialogCopy.cancel}
              highlighted={selected() === "cancel" || hovered() === "cancel"}
              fg={
                hovered() === "cancel"
                  ? theme().text.feedback.info.base
                  : selected() === "cancel"
                    ? theme().text.base
                    : theme().text.muted
              }
              onHover={(entering) => {
                if (entering) setHovered("cancel")
                else if (hovered() === "cancel") setHovered(undefined)
              }}
              onClick={() => { finish(false); }}
            />
          </box>
          <DialogFooter context={context} text={options.hint ?? dialogCopy.confirmHint} />
        </box>
      )
    },
  )
}

/** 统一风格提示框：显示单条消息与可悬浮确认按钮。 */
export function showUnifiedAlert(
  context: Context,
  options: UnifiedAlertOptions,
): Promise<void> {
  return runUnifiedDialog<undefined>(
    context,
    () => true,
    ({ finish, isSettled }) => {
      const [hovered, setHovered] = createSignal(false)
      const theme = () => context.theme
      const width = () => resolveDialogWidth(context)
      const dialogCopy = resolveMessages(undefined).dialog
      const km = dialogCopy.keymap

      context.keymap.layer(() => ({
        mode: "modal",
        enabled: !isSettled(),
        priority: 30,
        commands: bindCommands(
          [
            ["enter", () => { finish(undefined); }, { title: km.ok }],
            ["escape", () => { finish(undefined); }, { title: km.close }],
          ],
          { group: km.group },
        ),
      }))

      return (
        <box flexDirection="column" gap={1} paddingLeft={1} paddingRight={1} paddingBottom={1} width="100%">
          <DialogHeader
            context={context}
            title={options.title}
            width={width()}
            onClose={() => { finish(undefined); }}
          />
          <box paddingLeft={1} paddingRight={1}>
            <text fg={theme().text.base} wrapMode="word" selectable={false}>
              {options.message}
            </text>
          </box>
          <box flexDirection="row" paddingLeft={1}>
            <DialogButton
              theme={theme()}
              label={options.okLabel ?? dialogCopy.ok}
              highlighted={hovered()}
              fg={hovered() ? theme().text.feedback.info.base : theme().text.base}
              onHover={setHovered}
              onClick={() => { finish(undefined); }}
            />
          </box>
          <DialogFooter context={context} text={options.hint ?? dialogCopy.alertHint} />
        </box>
      )
    },
  )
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
