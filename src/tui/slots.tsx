/**
 * TUI 槽位注册表：侧栏分区（走跨插件优先级调度中心 `sidebar-hub`）与命令入口的声明式注册。
 *
 * 预期：
 *   - 侧栏分区按 `SIDEBAR_PRIORITY` 排序并可与 `my-opencode-toolkit` 自由交织；
 *   - 上下文占用（10）排第一，压缩炫彩进度条（12）紧随其下，历史迁移进度条（15）次之。
 */

import type { Context } from "@opencode/plugin/tui/context"
import { Show, type JSX } from "solid-js"

import type { Settings } from "../shared/settings.ts"
import { DropsCommand } from "./drops-command.tsx"
import { DropsSection } from "./panel/drops.tsx"
import { ModelPanel } from "./panel/model.tsx"
import { CachePanel, Panel, SummaryPanel } from "./panel/panels.tsx"
import { CompactionProgressPanel, GroupedProgressPanel, MigrationProgressPanel } from "./panel/progress-panels.tsx"
import { SettingsCommand } from "./settings.tsx"
import { registerSidebarItem, SIDEBAR_PRIORITY } from "./sidebar-hub.tsx"
import type { UpdateSettings } from "./types.ts"

/** 全部槽位共用的入参（插件上下文在注册时补齐）。 */
export interface TuiSlotShared {
  readonly settings: Settings
  readonly updateSettings: UpdateSettings
  readonly openDrops: (sessionID: string, messageID?: string) => void
}

/** 侧栏槽位渲染入参：宿主给出的会话 ID + 共用入参。 */
export interface SidebarSlotInput extends TuiSlotShared {
  readonly context: Context
  readonly sessionID: string
}

/** 应用槽位（命令）渲染入参：只带插件上下文与共用入参。 */
export interface AppSlotInput extends TuiSlotShared {
  readonly context: Context
}

/** 页脚槽位渲染入参：宿主给出的可选会话 ID（首页页脚可能没有会话）。 */
export interface FooterSlotInput extends TuiSlotShared {
  readonly context: Context
  readonly sessionID: string | undefined
}

/** 一条槽位声明：名称 + 挂载路径（sidebar.content 带 priority）+ 渲染函数。 */
export type TuiSlotDefinition =
  | {
      readonly name: string
      readonly append: "sidebar.content"
      readonly priority: number
      readonly render: (input: SidebarSlotInput) => JSX.Element
    }
  | {
      readonly name: string
      readonly prepend: "sidebar.content"
      readonly priority: number
      readonly render: (input: SidebarSlotInput) => JSX.Element
    }
  | {
      readonly name: string
      readonly append: "prompt.footer.status"
      readonly render: (input: FooterSlotInput) => JSX.Element
    }
  | {
      readonly name: string
      readonly append: "app"
      readonly render: (input: AppSlotInput) => JSX.Element
    }

export function defineTuiSlot<D extends TuiSlotDefinition>(definition: D): D {
  return Object.freeze({ ...definition })
}

/**
 * 全部内置槽位（侧栏分区通过 `priority` 与其他插件交织排序）。
 */
const TUI_SLOTS: readonly TuiSlotDefinition[] = [
  defineTuiSlot({
    name: "context-panel",
    append: "sidebar.content",
    priority: SIDEBAR_PRIORITY.CONTEXT,
    render: ({ context, sessionID, settings, updateSettings }: SidebarSlotInput) => (
      <Panel context={context} sessionID={sessionID} settings={settings} updateSettings={updateSettings} />
    ),
  }),
  defineTuiSlot({
    name: "compaction-progress-panel",
    append: "sidebar.content",
    priority: SIDEBAR_PRIORITY.COMPACTION_PROGRESS,
    render: ({ context, sessionID, settings }: SidebarSlotInput) => (
      <CompactionProgressPanel context={context} sessionID={sessionID} settings={settings} />
    ),
  }),
  defineTuiSlot({
    name: "migration-progress-panel",
    append: "sidebar.content",
    priority: SIDEBAR_PRIORITY.MIGRATION_PROGRESS,
    render: ({ context, settings }: SidebarSlotInput) => (
      <MigrationProgressPanel context={context} settings={settings} />
    ),
  }),
  defineTuiSlot({
    name: "grouped-progress-panel",
    append: "sidebar.content",
    priority: SIDEBAR_PRIORITY.BACKGROUND_PROGRESS,
    render: ({ context, sessionID, settings }: SidebarSlotInput) => (
      <GroupedProgressPanel context={context} sessionID={sessionID} settings={settings} />
    ),
  }),
  defineTuiSlot({
    name: "model-panel",
    append: "sidebar.content",
    priority: SIDEBAR_PRIORITY.MODEL,
    render: ({ context, sessionID, settings }: SidebarSlotInput) => (
      <Show when={settings.enabled}>
        <ModelPanel
          context={context}
          sessionID={sessionID}
          settings={settings}
        />
      </Show>
    ),
  }),
  defineTuiSlot({
    name: "cache-panel",
    append: "sidebar.content",
    priority: SIDEBAR_PRIORITY.CACHE,
    render: ({ context, sessionID, settings, updateSettings }: SidebarSlotInput) => (
      <CachePanel
        context={context}
        sessionID={sessionID}
        settings={settings}
        updateSettings={updateSettings}
      />
    ),
  }),
  defineTuiSlot({
    name: "summary-panel",
    append: "sidebar.content",
    priority: SIDEBAR_PRIORITY.SUMMARY,
    render: ({ context, sessionID, settings, updateSettings }: SidebarSlotInput) => (
      <SummaryPanel
        context={context}
        sessionID={sessionID}
        settings={settings}
        updateSettings={updateSettings}
      />
    ),
  }),
  defineTuiSlot({
    name: "cache-drops-panel",
    append: "sidebar.content",
    priority: SIDEBAR_PRIORITY.CACHE_DROPS,
    render: ({ context, sessionID, settings, updateSettings, openDrops }: SidebarSlotInput) => (
      <DropsSection
        context={context}
        sessionID={sessionID}
        settings={settings}
        updateSettings={updateSettings}
        onOpen={(messageID) => {
          openDrops(sessionID, messageID)
        }}
      />
    ),
  }),
  defineTuiSlot({
    name: "settings-command",
    append: "app",
    render: ({ context, settings, updateSettings }: AppSlotInput) => (
      <SettingsCommand context={context} settings={settings} updateSettings={updateSettings} />
    ),
  }),
  defineTuiSlot({
    name: "cache-drops-command",
    append: "app",
    render: ({ context, settings, openDrops }: AppSlotInput) => (
      <DropsCommand
        context={context}
        settings={settings}
        onOpen={(sessionID) => {
          openDrops(sessionID)
        }}
      />
    ),
  }),
]

/**
 * 输入：TUI 插件上下文 + 共用入参。
 * 输出：每个槽位的注销函数。
 * 预期：侧栏分区统一注册到跨插件优先级调度中心 `sidebar-hub`；应用与页脚槽位直连宿主。
 */
export function registerTuiSlots(
  context: Context,
  shared: TuiSlotShared,
): readonly (() => void)[] {
  return TUI_SLOTS.map((definition) => {
    if ("prepend" in definition || definition.append === "sidebar.content") {
      return registerSidebarItem(context, {
        id: `compressed-context:${definition.name}`,
        priority: definition.priority,
        render: (input) => definition.render({ context, sessionID: input.sessionID, ...shared }),
      })
    }
    if (definition.append === "prompt.footer.status") {
      return context.ui.slot({
        append: "prompt.footer.status",
        render: (input) => definition.render({ context, sessionID: input.sessionID, ...shared }),
      })
    }
    return context.ui.slot({
      append: "app",
      render: () => definition.render({ context, ...shared }),
    })
  })
}
