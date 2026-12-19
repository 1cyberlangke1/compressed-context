/**
 * 设置菜单动作与分组（由 `SETTINGS_SPEC` 自动派生，零手写重复清单）。
 *
 * 输入：`SETTINGS_SPEC` 单一事实源。
 * 输出：`SettingsAction` 字面量联合、`SETTINGS_ACTIONS`、`SETTINGS_GROUPS` 与 `ACTION_GROUPS`。
 * 预期：在 `SETTINGS_SPEC` 新增带 `action` 的功能字段后，`SettingsAction` 自动扩张，
 *       `tabs.ts` 的 `Record<SettingsAction, SettingsRow>` 立即在编译期报错，逼迫补齐 TUI。
 */

import { SETTINGS_GROUPS, SETTINGS_SPEC, type SettingsGroup } from "../../shared/schema-kit.ts"

export { SETTINGS_GROUPS, type SettingsGroup }

/** 从 `SETTINGS_SPEC` 编译期自动推导的全部设置动作联合类型。 */
export type SettingsAction = NonNullable<(typeof SETTINGS_SPEC)[keyof typeof SETTINGS_SPEC]["action"]>

/** 运行时从 `SETTINGS_SPEC` 自动推导的全部设置动作列表。 */
export const SETTINGS_ACTIONS: readonly SettingsAction[] = Object.values(SETTINGS_SPEC)
  .map((def) => def.action)
  .filter((action): action is SettingsAction => action !== undefined)

/** 运行时从 `SETTINGS_SPEC` 自动推导的动作 → 功能域分页归属表。 */
export const ACTION_GROUPS: Record<SettingsAction, SettingsGroup> = (() => {
  const groups = {} as Record<SettingsAction, SettingsGroup>
  for (const def of Object.values(SETTINGS_SPEC)) {
    if (def.action !== undefined) {
      if (def.group === undefined) {
        throw new Error(`setting ${def.key} declares action ${def.action} without a group`)
      }
      groups[def.action] = def.group
    }
  }
  return groups
})()
