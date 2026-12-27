/**
 * 统一风格子弹窗外壳与生命周期原语。
 *
 * 输入：TUI 上下文、标题、宽度、底部提示与关闭回调。
 * 输出：`DialogShell`、`DialogButton`、`resolveDialogWidth`、`applyCompactCentered` 与 Promise 化生命周期 `runUnifiedDialog`。
 * 预期：与具体业务弹窗解耦，供 `sub-dialogs.tsx` 复用，避免重复实现顶栏 `esc` 悬停变红与防双回调关闭逻辑。
 */

import type { Context } from "@opencode/plugin/tui/context"
import { createSignal, onCleanup, Show, type JSX } from "solid-js"

import { resolveMessages } from "../../i18n/index.ts"
import { CloseButton, fitSingleLine, StaticText } from "./ui-kit-primitives.tsx"

export function resolveDialogWidth(context: Context, maxWidth = 84): number {
  const raw = context.renderer.width
  const effective = Number.isFinite(raw) && raw > 0 ? raw : maxWidth
  const margin = effective < 50 ? 2 : 4
  return Math.max(1, Math.min(maxWidth, effective - margin))
}

export function DialogShell(props: {
  readonly context: Context
  readonly title: string
  readonly width: number
  readonly onClose: () => void
  readonly footer?: string
  readonly children: JSX.Element
}) {
  const theme = () => props.context.theme
  return (
    <box flexDirection="column" gap={1} paddingLeft={1} paddingRight={1} paddingBottom={1} width="100%">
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
        <CloseButton theme={theme()} onClose={props.onClose} />
      </box>
      {props.children}
      <Show when={props.footer !== undefined}>
        <box flexDirection="row" width="100%" flexShrink={0} minHeight={1} paddingLeft={1} paddingRight={1}>
          <text fg={theme().text.muted} wrapMode="word" selectable={false}>
            {props.footer ?? ""}
          </text>
        </box>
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
  locale?: string,
  dismissValue: T = undefined as T,
): Promise<T> {
  return new Promise((resolve) => {
    const [settled, setSettled] = createSignal(false)
    let active = true
    const finish = (value: T): void => {
      if (settled()) return
      setSettled(true)
      setTimeout(() => {
        if (active && clearOn(value)) context.ui.dialog.clear()
        resolve(value)
      }, 0)
    }
    const dialogCopy = resolveMessages(locale).dialog
    context.ui.dialog.show(() => {
      onCleanup(() => {
        active = false
        if (!settled()) {
          setSettled(true)
          resolve(dismissValue)
        }
      })
      return render({
        finish,
        isSettled: settled,
        theme: () => context.theme,
        width: () => resolveDialogWidth(context),
        dialogCopy,
        km: dialogCopy.keymap,
      })
    })
    applyCompactCentered(context)
  })
}
