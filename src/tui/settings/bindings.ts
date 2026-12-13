/**
 * 输入：`SETTINGS_SPEC` 声明表（每字段带菜单动作或 UI 状态原因）。
 * 输出：`SettingUiBinding` 类型与 `SETTING_UI_BINDINGS` 绑定表。
 * 预期：与 `Settings` 键穷举对应，由声明派生——字段带动作进菜单、带原因留作本地 UI 状态、
 *       `models` 固定为按模型分区入口；动作名不在 `SETTINGS_ACTIONS` 内时声明期抛错，
 *       新增字段漏标动作/原因会被契约测试拦截，不再静默漂移。
 */

import { SETTINGS_SPEC } from "../../shared/settings.ts"
import type { Settings } from "../../shared/settings.ts"
import { SETTINGS_ACTIONS, type SettingsAction } from "./actions.ts"

/**
 * 输入：Settings 的任一键。
 * 输出：该键在 TUI 设置菜单中的绑定方式——普通动作、按模型分区入口，
 *       或仅本地 UI 状态（折叠态 / 已关闭提醒，不进设置菜单）。
 * 预期：与 `Settings` 穷举对应，新增 Settings 字段而漏登记时由派生构造 + 契约测试报错。
 */
export type SettingUiBinding =
  | { readonly kind: "action"; readonly action: SettingsAction }
  | { readonly kind: "section"; readonly section: "models" }
  | { readonly kind: "ui-state"; readonly reason: string }

/**
 * 输入：声明表中的动作名。
 * 输出：已校验属 `SettingsAction` 的动作。
 * 预期：声明写了不存在的动作名时抛错，漂移在启动期即被发现（契约测试另行断言全集一致）。
 */
function checkedAction(action: string, field: string): SettingsAction {
  if (!(SETTINGS_ACTIONS as readonly string[]).includes(action)) {
    throw new Error(`setting ${field} declares unknown UI action: ${action}`)
  }
  return action as SettingsAction
}

/**
 * 输入：无（模块常量）。
 * 输出：`Settings` 每键的菜单绑定。
 * 预期：带 `action` 的声明 → action 绑定；带 `uiStateReason` 的声明 → ui-state 绑定；
 *       两者都缺的声明在此抛错（必须二选一）；`models` 为按模型分区入口。
 */
function buildBindings(): Record<keyof Settings, SettingUiBinding> {
  const bindings = {} as Record<keyof Settings, SettingUiBinding>
  for (const [key, def] of Object.entries(SETTINGS_SPEC) as readonly (readonly [
    keyof Settings,
    (typeof SETTINGS_SPEC)[keyof typeof SETTINGS_SPEC],
  ])[]) {
    if (def.action !== undefined) {
      bindings[key] = { kind: "action", action: checkedAction(def.action, key) }
    } else if (def.uiStateReason !== undefined) {
      bindings[key] = { kind: "ui-state", reason: def.uiStateReason }
    } else {
      throw new Error(`setting ${key} must declare an action or a uiStateReason`)
    }
  }
  bindings.models = { kind: "section", section: "models" }
  return bindings
}

/** `Settings` 每个键到 TUI 菜单的绑定；由声明表派生，与 `Settings` 键穷举一致。 */
export const SETTING_UI_BINDINGS: Record<keyof Settings, SettingUiBinding> = buildBindings()
