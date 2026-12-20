/**
 * 统一风格子弹窗外壳与生命周期原语。
 *
 * 输入：TUI 上下文、标题、宽度、底部提示与关闭回调。
 * 输出：`DialogShell`、`DialogButton`、`resolveDialogWidth`、`applyCompactCentered` 与 Promise 化生命周期 `runUnifiedDialog`。
 * 预期：与具体业务弹窗解耦，供 `sub-dialogs.tsx` 复用，避免重复实现顶栏 `esc` 悬停变红与防双回调关闭逻辑。
 */

import type { Context } from "@opencode/plugin/tui/context"
import { createSignal, Show, type JSX } from "solid-js"

import { resolveMessages } from "../../i18n/index.ts"
import { fitSingleLine, StaticText } from "./ui-kit-primitives.tsx"

export function resolveDialogWidth(context: Context): number {
  return Math.max(44, Math.min(84, context.renderer.width - 4))
}

function DialogHeader(props: {
  readonly context: Context
  readonly title: string
  readonly width: number
  readonly onClose: () => void
}) {
  const [escHovered, setEscHovered] = createSignal(false)
  const theme = () => props.context.theme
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
      <StaticText fg={theme().text.base}>
        <b>{fitSingleLine(props.title, Math.max(12, props.width - 10))}</b>
      </StaticText>
      <StaticText
        fg={escHovered() ? theme().text.feedback.error.base : theme().text.muted}
        onHover={setEscHovered}
        onClick={props.onClose}
      >
        esc
      </StaticText>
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

export function DialogShell(props: {
  readonly context: Context
  readonly title: string
  readonly width: number
  readonly onClose: () => void
  readonly footer?: string
  readonly children: JSX.Element
}) {
  return (
    <box flexDirection="column" gap={1} paddingLeft={1} paddingRight={1} paddingBottom={1} width="100%">
      <DialogHeader context={props.context} title={props.title} width={props.width} onClose={props.onClose} />
      {props.children}
      <Show when={props.footer !== undefined}>
        <DialogFooter context={props.context} text={props.footer ?? ""} />
      </Show>
    </box>
  )
}

export function DialogButton(props: {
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
      backgroundColor={props.highlighted ? props.theme.background.raised.high : props.theme.background.base}
      onMouseOver={() => { props.onHover(true) }}
      onMouseOut={() => { props.onHover(false) }}
      onMouseUp={props.onClick}
    >
      <StaticText fg={props.fg}>{`[ ${props.label} ]`}</StaticText>
    </box>
  )
}

export function applyCompactCentered(context: Context): void {
  context.ui.dialog.set({ size: "medium", centered: true })
}

/** 统一 Promise 化弹窗生命周期：防止双回调闪退，并在关闭时按条件清理宿主弹窗栈。 */
export function runUnifiedDialog<T>(
  context: Context,
  clearOn: (value: T) => boolean,
  render: (api: {
    readonly finish: (value: T) => void
    readonly isSettled: () => boolean
    readonly theme: () => Context["theme"]
    readonly width: () => number
    readonly dialogCopy: ReturnType<typeof resolveMessages>["dialog"]
    readonly km: ReturnType<typeof resolveMessages>["dialog"]["keymap"]
  }) => JSX.Element,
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
    const dialogCopy = resolveMessages(undefined).dialog
    context.ui.dialog.show(() =>
      render({
        finish,
        isSettled: () => settled,
        theme: () => context.theme,
        width: () => resolveDialogWidth(context),
        dialogCopy,
        km: dialogCopy.keymap,
      }),
    )
    applyCompactCentered(context)
  })
}
