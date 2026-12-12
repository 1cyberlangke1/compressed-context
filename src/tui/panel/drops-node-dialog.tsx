import type { Context } from "@opencode/plugin/tui/context"
import { createMemo, createSignal, For } from "solid-js"

import type { resolveMessages } from "../../i18n/index.ts"
import type { CacheDropNode } from "../../shared/cache-drops.ts"
import { valueAtPath } from "../../shared/cache-drops.ts"
import { prettyJsonLines } from "./drops-format.ts"

/**
 * 输入：被点开的叶子节点 + 文案 + 键路径 + 内联完整报文。
 * 输出：可滚动的原始内容弹窗；完整值从内联报文按路径取，拿不到时退回记录里的截断原文。
 * 预期：JSON 两空格缩进，超宽行靠横向滚动；横竖都能滚，不撑开主界面。
 */
export function NodeTextDialog(props: {
  readonly context: Context
  readonly copy: ReturnType<typeof resolveMessages>
  readonly node: CacheDropNode
  readonly path: readonly string[]
  readonly body: string | undefined
  readonly onBack: () => void
}) {
  const theme = props.context.theme
  const [hovered, setHovered] = createSignal(false)
  const lines = createMemo(() => {
    const body = props.body
    if (body !== undefined) {
      try {
        const found = valueAtPath(JSON.parse(body) as unknown, props.path)
        if (found.ok && found.value !== undefined) return prettyJsonLines(JSON.stringify(found.value))
      } catch {
        // 解析失败时退回截断原文
      }
    }
    return prettyJsonLines(props.node.text)
  })
  /**
   * 内容宽度：最长行的码点数 + 1。
   * 预期：不封顶——行盒宽度必须覆盖最长行，横向滚动才能拉到行尾；封顶会让更长的行被裁掉且滚不到。
   */
  const width = createMemo(() => {
    let max = 24
    for (const line of lines()) {
      const size = Array.from(line).length
      if (size > max) max = size
    }
    return max + 1
  })
  const height = createMemo(() => {
    const size = props.context.renderer.height
    return Math.max(8, Math.min(26, (Number.isFinite(size) && size > 0 ? size : 40) - 8))
  })
  return (
    <box paddingLeft={3} paddingRight={3} paddingBottom={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between" gap={1}>
        <text fg={theme.text.base} wrapMode="word">
          <b>{`${props.copy.drops.nodeTitle} ${props.path.join("/")}`}</b>
        </text>
        <text
          fg={hovered() ? theme.text.feedback.error.base : theme.text.muted}
          flexShrink={0}
          onMouseOver={() => {
            setHovered(true)
          }}
          onMouseOut={() => {
            setHovered(false)
          }}
          onMouseUp={() => {
            props.onBack()
          }}
        >
          {props.copy.drops.closeLabel}
        </text>
      </box>
      <text fg={theme.text.muted}>
        {props.node.truncated === true
          ? `${props.copy.drops.chars(props.node.chars.toLocaleString())} · ${props.copy.drops.truncated}`
          : props.copy.drops.chars(props.node.chars.toLocaleString())}
      </text>
      <scrollbox height={height()} scrollX={true} scrollY={true} focused={true} width="100%">
        <For each={lines()}>
          {(line) => (
            <text fg={theme.text.base} width={width()} flexShrink={0} wrapMode="none">
              {line.length === 0 ? " " : line}
            </text>
          )}
        </For>
      </scrollbox>
    </box>
  )
}
