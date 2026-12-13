/**
 * TUI 槽位注册表：侧栏分区与命令入口的声明式注册。
 *
 * 输入：各槽位的名称、挂载路径（`sidebar.content` / `app`）与渲染函数。
 * 输出：`TUI_SLOTS` 注册表与 `registerTuiSlots` 批量注册函数。
 * 预期：新增侧栏分区、页脚或弹窗命令槽时只在这里加一条声明，
 *       `main.tsx` 无需再改接线；每条声明的 props 由其渲染函数显式组装，
 *       注册顺序即挂载顺序（侧栏分区自上而下、命令在最后）。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { JSX } from "solid-js"

import type { Settings } from "../shared/settings.ts"
import { DropsCommand } from "./drops-command.tsx"
import { DropsSection } from "./panel/drops.tsx"
import { CachePanel, ModelPanel, Panel, SummaryPanel } from "./panel/panels.tsx"
import { SettingsCommand } from "./settings.tsx"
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

/** 一条槽位声明：名称 + 挂载路径 + 渲染函数。 */
export type TuiSlotDefinition =
  | {
      readonly name: string
      readonly append: "sidebar.content"
      readonly render: (input: SidebarSlotInput) => JSX.Element
    }
  | {
      readonly name: string
      readonly append: "app"
      readonly render: (input: AppSlotInput) => JSX.Element
    }

/**
 * 输入：槽位声明。
 * 输出：冻结的声明（原样保留类型判别）。
 * 预期：声明处即被类型检查——挂载路径与入参形状必须匹配，漏字段编译期报错。
 */
export function defineTuiSlot<D extends TuiSlotDefinition>(definition: D): D {
  return Object.freeze({ ...definition })
}

/**
 * 全部内置槽位（顺序即挂载顺序）。
 * 输入：无（模块常量）。
 * 输出：模型设置 / 上下文构成 / 缓存记录 / 摘要块 / 缓存突变侧栏分区 + 两个命令入口。
 * 预期：侧栏分区各注册成独立 slot，宿主 `sidebar.content` 的 gap 负责分区间的空行。
 */
export const TUI_SLOTS: readonly TuiSlotDefinition[] = [
  defineTuiSlot({
    name: "model-panel",
    append: "sidebar.content",
    render: ({ context, sessionID, settings, updateSettings }) => (
      <ModelPanel
        context={context}
        sessionID={sessionID}
        settings={settings}
        updateSettings={updateSettings}
      />
    ),
  }),
  defineTuiSlot({
    name: "context-panel",
    append: "sidebar.content",
    render: ({ context, sessionID, settings, updateSettings }) => (
      <Panel context={context} sessionID={sessionID} settings={settings} updateSettings={updateSettings} />
    ),
  }),
  defineTuiSlot({
    name: "cache-panel",
    append: "sidebar.content",
    render: ({ context, sessionID, settings, updateSettings }) => (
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
    render: ({ context, sessionID, settings, updateSettings }) => (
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
    render: ({ context, sessionID, settings, updateSettings, openDrops }) => (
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
    render: ({ context, settings, updateSettings }) => (
      <SettingsCommand context={context} settings={settings} updateSettings={updateSettings} />
    ),
  }),
  defineTuiSlot({
    name: "cache-drops-command",
    append: "app",
    render: ({ context, settings, openDrops }) => (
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
 * 输入：TUI 插件上下文 + 共用入参（设置、写回函数、打开缓存突变弹窗的回调）。
 * 输出：每个槽位的注销函数（顺序与注册表一致）。
 * 预期：单次遍历完成全部注册；侧栏槽位把宿主的 sessionID 透传给渲染函数。
 */
export function registerTuiSlots(
  context: Context,
  shared: TuiSlotShared,
): readonly (() => void)[] {
  return TUI_SLOTS.map((definition) => {
    if (definition.append === "sidebar.content") {
      return context.ui.slot({
        append: "sidebar.content",
        render: (input) => definition.render({ context, sessionID: input.sessionID, ...shared }),
      })
    }
    return context.ui.slot({
      append: "app",
      render: () => definition.render({ context, ...shared }),
    })
  })
}
