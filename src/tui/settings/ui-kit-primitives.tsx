/**
 * 通用 TUI 设置面板底层原语。
 *
 * 输入：主题色板、文本、悬浮与点击回调、单行显示宽预算。
 * 输出：防折行 `StaticText`、惰性键控悬停辅助 `keyedHover` / `hoverProps`、单行截断 `fitSingleLine`、自动聚焦 `FocusTextarea` 与 `StepperButton`。
 * 预期：与业务/状态解耦，供 `ui-kit.tsx`、`ui-kit-controls.tsx`、`dialog-shell.tsx` 与 `sub-dialogs.tsx` 共同复用。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { MouseEvent, TextareaRenderable } from "@opentui/core"
import { createSignal, onCleanup, Show, type JSX } from "solid-js"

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
  let focusTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  onCleanup(() => {
    disposed = true
    if (focusTimer !== undefined) {
      clearTimeout(focusTimer)
      focusTimer = undefined
    }
  })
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
        if (focusTimer !== undefined) clearTimeout(focusTimer)
        focusTimer = setTimeout(() => {
          focusTimer = undefined
          if (!disposed && !el.isDestroyed) el.focus()
        }, 1)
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

/** 统一鼠标滚轮事件转换：把 OpenTUI `onMouseScroll` 转成离散行增量（上负下正）。 */
export function wheelScrollHandler(
  onStep: (delta: number) => void,
  linesPerTick = 3,
): (event: MouseEvent) => void {
  return (event) => {
    const direction = event.scroll?.direction
    if (direction !== "up" && direction !== "down") return
    event.stopPropagation()
    const ticks = Math.max(1, event.scroll?.delta ?? 1)
    onStep((direction === "up" ? -1 : 1) * ticks * linesPerTick)
  }
}

/** 统一悬浮变红关闭按钮（`esc` / `×`）。 */
export function CloseButton(props: {
  readonly theme: Context["theme"]
  readonly label?: string
  readonly onClose: () => void
}) {
  const [hovered, setHovered] = createSignal(false)
  return (
    <box flexShrink={0}>
      <StaticText
        fg={hovered() ? props.theme.text.feedback.error.base : props.theme.text.muted}
        onHover={setHovered}
        onClick={(event) => {
          event.stopPropagation()
          props.onClose()
        }}
      >
        {props.label ?? "esc"}
      </StaticText>
    </box>
  )
}

/** 统一悬浮变色交互按钮：悬浮自动高亮（success 语义色）并加粗。 */
export function HoverButton(props: {
  readonly theme: Context["theme"]
  readonly label: string
  readonly onPress: () => void
}) {
  const [hovered, setHovered] = createSignal(false)
  const fg = () =>
    hovered() ? props.theme.text.feedback.success.base : props.theme.text.muted
  const bg = () =>
    hovered() ? props.theme.background.raised.high : props.theme.background.base
  return (
    <box
      flexShrink={0}
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={bg()}
      onMouseOver={() => { setHovered(true) }}
      onMouseOut={() => { setHovered(false) }}
      onMouseUp={(event) => {
        event.stopPropagation()
        props.onPress()
      }}
    >
      <StaticText fg={fg()}>{hovered() ? <b>{props.label}</b> : props.label}</StaticText>
    </box>
  )
}

/**
 * 统一风格搜索栏（`▍ ⌕` 图标 + 自动聚焦单行输入框 + 可选计数）。
 * 供 `showUnifiedSelect`、`SettingsPickerOverlay` 与后续弹窗复用，保证全插件搜索框外观与交互一致。
 */
export function SearchBar(props: {
  readonly theme: Context["theme"]
  readonly value: string
  readonly placeholder: string
  readonly onChange: (text: string) => void
  readonly countText?: string
  readonly countEmpty?: boolean
}) {
  return (
    <box
      flexDirection="row"
      alignItems="center"
      width="100%"
      height={1}
      paddingRight={1}
      gap={1}
      backgroundColor={props.theme.background.raised.high}
    >
      <StaticText fg={props.value.length > 0 ? props.theme.text.feedback.info.base : props.theme.text.muted}>
        {"▍ ⌕"}
      </StaticText>
      <box flexGrow={1} height={1}>
        <FocusTextarea
          theme={props.theme}
          flexGrow={1}
          initialValue={props.value}
          placeholder={props.placeholder}
          onChange={props.onChange}
        />
      </box>
      <Show when={props.countText !== undefined}>
        <StaticText
          fg={props.countEmpty === true ? props.theme.text.feedback.warning.base : props.theme.text.muted}
        >
          {props.countText ?? ""}
        </StaticText>
      </Show>
    </box>
  )
}

/** 侧边栏统一可折叠分区标题行（箭头 + 加粗标题 + 可选右侧附加元素）。 */
export function SectionHeader(props: {
  readonly theme: Context["theme"]
  readonly title: string
  readonly expanded: boolean
  readonly onToggle: () => void
  readonly suffix?: JSX.Element
}) {
  return (
    <box flexDirection="row" height={1} onMouseDown={props.onToggle}>
      <box flexDirection="row" gap={1}>
        <text fg={props.theme.text.base}>{props.expanded ? "▼" : "▶"}</text>
        <text fg={props.theme.text.base}>
          <b>{props.title}</b>
        </text>
        {props.suffix}
      </box>
    </box>
  )
}
