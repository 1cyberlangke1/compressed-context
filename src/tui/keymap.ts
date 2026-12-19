import type { KeymapCommand } from "@opencode/plugin/tui/context"

/** 一条简洁绑定项：键位 + 回调 + 可选标题/ID 覆盖。 */
export type CommandBinding = readonly [
  bind: string,
  run: () => void,
  meta?: { readonly title?: string; readonly id?: string },
]

/**
 * 输入：绑定列表 + 公共元数据（group / title / idPrefix）。
 * 输出：`context.keymap.layer` 可直接使用的命令数组。
 * 预期：把重复的 `{ bind, title, group, run }` / `{ id, title, bind, run }` 对象样板收敛到单处。
 */
export function bindCommands(
  entries: readonly CommandBinding[],
  defaults: { readonly group?: string; readonly title?: string; readonly idPrefix?: string } = {},
): KeymapCommand[] {
  return entries.map(([bind, run, meta]) => {
    const title = meta?.title ?? defaults.title
    const id = meta?.id ?? (defaults.idPrefix === undefined ? undefined : `${defaults.idPrefix}.${bind}`)
    return {
      ...(id === undefined ? {} : { id }),
      bind,
      ...(title === undefined ? {} : { title }),
      ...(defaults.group === undefined ? {} : { group: defaults.group }),
      run,
    }
  })
}
