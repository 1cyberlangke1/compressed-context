/**
 * 跨插件侧边栏优先级调度中心（v1）。
 *
 * 输入：各插件通过 `registerSidebarItem` 注册的侧栏分区（id、priority、render）。
 * 输出：在进程级 `globalThis[Symbol.for("my-opencode-sidebar-hub:v1")]` 共享单一宿主槽位，
 *       按 `priority` 从小到大排序渲染，支持 `[插件A][插件B][插件A]` 任意交织。
 * 预期：
 *   - 任意一个插件单独安装即可独立工作；两个及以上插件共存时自动合并到同一托管槽位；
 *   - 宿主插件卸载后若仍有其他插件分区，自动将槽位托管权移交给剩余插件；
 *   - 变更通知使用纯 JS listener，避免跨 bundle 时 SolidJS 信号追踪失效。
 */

import type { Context } from "@opencode/plugin/tui/context"
import { createSignal, ErrorBoundary, For, onCleanup, Show, type JSX } from "solid-js"

/** 跨插件共享的进程级注册表键。 */
export const SIDEBAR_HUB_SYMBOL = Symbol.for("my-opencode-sidebar-hub:v1")

/** 约定优先级常量，供各插件对齐交织顺序。 */
export const SIDEBAR_PRIORITY = {
  /** 上下文占用显示（最高优先级）。 */
  CONTEXT: 10,
  /** 压缩实时进度条（仅次于上下文占用，压缩时显示）。 */
  COMPACTION_PROGRESS: 12,
  /** 历史索引迁移进度条（迁移时显示）。 */
  MIGRATION_PROGRESS: 15,
  /** 统一分组后台进度条（模型下载、索引构建等耗时任务显示）。 */
  BACKGROUND_PROGRESS: 16,
  /** 目标面板（toolkit）。 */
  GOAL: 20,
  /** 模型设置面板（compressed-context）。 */
  MODEL: 25,
  /** 缓存记录面板（compressed-context）。 */
  CACHE: 30,
  /** 摘要块面板（compressed-context）。 */
  SUMMARY: 35,
  /** 定时任务面板（toolkit）。 */
  SCHEDULING: 40,
  /** 缓存突变面板（compressed-context）。 */
  CACHE_DROPS: 50,
  /** 工具统计面板（toolkit）。 */
  TOOLS: 60,
  /** 子代理面板（toolkit）。 */
  SUBAGENTS: 70,
} as const

export interface SidebarHubItem {
  readonly id: string
  readonly priority: number
  readonly render: (input: { readonly sessionID: string }) => JSX.Element
}

interface RegisteredEntry extends SidebarHubItem {
  readonly order: number
  readonly context: Context
}

export interface SidebarHubState {
  readonly items: Map<string, RegisteredEntry>
  readonly listeners: Set<() => void>
  nextOrder: number
  hostContext: Context | undefined
  hostDispose: (() => void) | undefined
}

/** 输入：无；输出：进程级唯一侧栏调度中心状态。 */
function isValidSidebarHub(candidate: unknown): candidate is SidebarHubState {
  if (typeof candidate !== "object" || candidate === null) return false
  const rec = candidate as Partial<SidebarHubState>
  return (
    rec.items instanceof Map &&
    rec.listeners instanceof Set &&
    typeof rec.nextOrder === "number" &&
    Number.isFinite(rec.nextOrder)
  )
}

export function getSidebarHub(): SidebarHubState {
  const host = globalThis as Record<PropertyKey, unknown>
  const existing = host[SIDEBAR_HUB_SYMBOL]
  if (isValidSidebarHub(existing)) return existing
  const created: SidebarHubState = {
    items: new Map(),
    listeners: new Set(),
    nextOrder: 0,
    hostContext: undefined,
    hostDispose: undefined,
  }
  host[SIDEBAR_HUB_SYMBOL] = created
  return created
}

/** 输入：调度中心状态；输出：按 priority 升序、同优先级按注册顺序排列的只读数组。 */
function sortedSidebarItems(hub: SidebarHubState): readonly SidebarHubItem[] {
  return [...hub.items.values()].sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.order - b.order))
}

function notifyHub(hub: SidebarHubState): void {
  for (const listener of hub.listeners) {
    try {
      listener()
    } catch {
      // 单个监听异常不影响其他渲染器更新
    }
  }
}

/** 宿主托管容器：订阅 hub 变更并按优先级渲染所有插件的侧栏分区。 */
export function SidebarHubHost(props: { readonly hub: SidebarHubState; readonly sessionID: string }): JSX.Element {
  const [items, setItems] = createSignal<readonly SidebarHubItem[]>(sortedSidebarItems(props.hub))
  const refresh = (): void => {
    setItems(sortedSidebarItems(props.hub))
  }
  props.hub.listeners.add(refresh)
  onCleanup(() => {
    props.hub.listeners.delete(refresh)
  })

  return (
    <box width="100%" flexDirection="column" gap={1}>
      <Show when={props.sessionID} keyed>
        {(sessionID) => (
          <For each={items()}>
            {(item) => (
              <ErrorBoundary fallback={() => null}>
                {(() => {
                  try {
                    return item.render({ sessionID })
                  } catch {
                    return null
                  }
                })()}
              </ErrorBoundary>
            )}
          </For>
        )}
      </Show>
    </box>
  )
}

function mountHost(hub: SidebarHubState, context: Context): boolean {
  if (hub.hostDispose !== undefined) return true
  try {
    const dispose = context.ui.slot({
      append: "sidebar.content",
      render: (input) => <SidebarHubHost hub={hub} sessionID={input.sessionID} />,
    })
    hub.hostContext = context
    hub.hostDispose = dispose
    return true
  } catch {
    hub.hostContext = undefined
    hub.hostDispose = undefined
    return false
  }
}

function releaseHost(hub: SidebarHubState): void {
  const dispose = hub.hostDispose
  hub.hostDispose = undefined
  hub.hostContext = undefined
  try {
    dispose?.()
  } catch {
    // 宿主销毁抛错绝不阻断其余插件的接管与清理
  }
}

/**
 * 输入：插件 TUI 上下文 + 侧栏分区定义（id、priority、render）。
 * 输出：注销函数。
 * 预期：注册后立即可在统一侧栏槽位按 priority 排序展示；注销时自动清理并在必要时移交宿主。
 */
export function registerSidebarItem(context: Context, item: SidebarHubItem): () => void {
  const hub = getSidebarHub()
  const existing = hub.items.get(item.id)
  const order = existing === undefined ? hub.nextOrder++ : existing.order
  const entry: RegisteredEntry = { ...item, order, context }
  hub.items.set(item.id, entry)
  mountHost(hub, context)
  notifyHub(hub)

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    const current = hub.items.get(item.id)
    if (current === entry) {
      hub.items.delete(item.id)
    }
    if (hub.items.size === 0) {
      releaseHost(hub)
      return
    }
    if (hub.hostContext === context) {
      let hasOwn = false
      const fallbacks: Context[] = []
      for (const entry of hub.items.values()) {
        if (entry.context === context) {
          hasOwn = true
          break
        }
        if (!fallbacks.includes(entry.context)) {
          fallbacks.push(entry.context)
        }
      }
      if (!hasOwn && fallbacks.length > 0) {
        releaseHost(hub)
        for (const candidate of fallbacks) {
          if (mountHost(hub, candidate)) break
        }
      }
    }
    notifyHub(hub)
  }
}

/** 仅供测试清理全局状态。 */
export function resetSidebarHubForTest(): void {
  const hub = getSidebarHub()
  releaseHost(hub)
  hub.items.clear()
  hub.listeners.clear()
  hub.nextOrder = 0
}
