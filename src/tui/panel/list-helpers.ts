import { createEffect, createSignal, onCleanup, type Accessor } from "solid-js"

/** 与摘要块 / 缓存突变列表一致的侧栏滚动高度上限：跟随终端高度并夹在 5..12 行。 */
export function sidebarListHeight(rendererHeight: number): number {
  const safeHeight = Number.isFinite(rendererHeight) && rendererHeight > 0 ? rendererHeight : 40
  return Math.max(5, Math.min(12, Math.floor(safeHeight / 5)))
}

/**
 * 列表行 hover 动画指示器状态：只在有行被 hover 时启动 180ms 两帧切换，移出或销毁时清理定时器。
 */
export function useHoverCaret(): {
  readonly hovered: Accessor<string | undefined>
  readonly setHovered: (id: string | undefined) => void
  readonly clearIfHovered: (id: string) => void
  readonly caret: (id: string) => string
} {
  const [hovered, setHovered] = createSignal<string | undefined>(undefined)
  const [frame, setFrame] = createSignal(0)

  createEffect(() => {
    if (hovered() === undefined) {
      setFrame(0)
      return
    }
    const timer = setInterval(() => setFrame((value) => (value + 1) % 2), 180)
    onCleanup(() => {
      clearInterval(timer)
    })
  })

  return {
    hovered,
    setHovered,
    clearIfHovered: (id) => {
      setHovered((current) => (current === id ? undefined : current))
    },
    caret: (id) => (hovered() === id ? (frame() === 0 ? "▸ " : " ▸") : "  "),
  }
}
