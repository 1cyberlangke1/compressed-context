/**
 * 通用 TUI 设置面板底层原语。
 *
 * 输入：主题色板、文本、悬浮与点击回调、单行显示宽预算。
 * 输出：防折行 `StaticText`、惰性键控悬停辅助 `keyedHover` / `hoverProps`、单行截断 `fitSingleLine`、自动聚焦 `FocusTextarea` 与 `StepperButton`。
 * 预期：与业务/状态解耦，供 `ui-kit.tsx`、`ui-kit-controls.tsx`、`dialog-shell.tsx` 与 `sub-dialogs.tsx` 共同复用。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { MouseEvent, TextareaRenderable } from "@opentui/core"
import type { JSX } from "solid-js"

import { charDisplayWidth, displayWidth, truncateDisplay } from "../../shared/display-width.ts"

export { displayWidth }

export function StaticText(props: {
  readonly fg: Context["theme"]["text"]["base"] | string
  readonly children: string | JSX.Element
  readonly onHover?: (entering: boolean) => void
  readonly onClick?: (event: MouseEvent) => void
}) {
  return (
    <text
      fg={props.fg}
      wrapMode="none"
      selectable={false}
      {...(props.onHover
        ? {
            onMouseOver: () => { props.onHover?.(true) },
            onMouseOut: () => { props.onHover?.(false) },
          }
        : {})}
      {...(props.onClick ? { onMouseUp: props.onClick } : {})}
    >
      {props.children}
    </text>
  )
}

/** 惰性键控悬停处理器：`key` 可传入 thunk，避免在 SolidJS 组件体内提前求值响应式信号。 */
export function keyedHover<K>(
  getter: () => K | undefined,
  setter: (value: K | undefined) => void,
  key: K | (() => K),
): (entering: boolean) => void {
  return (entering) => {
    const k = typeof key === "function" ? (key as () => K)() : key
    if (entering) setter(k)
    else if (getter() === k) setter(undefined)
  }
}

export function hoverProps<K>(
  getter: () => K | undefined,
  setter: (v: K | undefined) => void,
  key: K | (() => K),
) {
  const onHover = keyedHover(getter, setter, key)
  return { onMouseOver: () => { onHover(true) }, onMouseOut: () => { onHover(false) } }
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
    const w = charDisplayWidth((chars[i] ?? "").codePointAt(0) ?? 0)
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
    return `${takeHead(text, Math.max(3, budget - 1 - tailBudget))}…${takeTail(text, tailBudget)}`
  }
  return truncateDisplay(text, budget)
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
      onContentChange={() => { props.onChange(node?.plainText ?? "") }}
      ref={(el: TextareaRenderable) => {
        node = el
        props.onRef?.(el)
        setTimeout(() => { if (!el.isDestroyed) el.focus() }, 1)
      }}
    />
  )
}

/** 步进器按钮（◀ / 值 / ▶）：统一悬浮高亮与阻止冒泡点击。 */
export function StepperButton(props: {
  readonly theme: Context["theme"]
  readonly label: string
  readonly active: boolean
  readonly muted: boolean
  readonly onHover: (entering: boolean) => void
  readonly onClick: () => void
}) {
  const fg = () =>
    props.active
      ? props.theme.text.feedback.info.base
      : props.muted
        ? props.theme.text.muted
        : props.theme.text.base
  return (
    <StaticText
      fg={fg()}
      onHover={props.onHover}
      onClick={(event) => {
        event.stopPropagation()
        props.onClick()
      }}
    >
      {props.label}
    </StaticText>
  )
}
