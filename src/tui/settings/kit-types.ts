/**
 * 声明式 TUI 设置面板的防呆类型与纯导航工具。
 *
 * 输入：无（类型定义与纯函数）。
 * 输出：6 种控件行类型（toggle / segment / select / stepper / text / action）+ header、
 *       分页/作用域模型、导航与契约校验函数。
 * 预期：
 *   1. `segment` 选项在编译期锁定为 2~3 项固定元组，超过 3 项直接触发 TS 编译报错，
 *      防止语言等可扩展枚举撑爆单行布局；
 *   2. 纯函数无 JSX/宿主依赖，可直接被 Vitest 单测与架构契约测试调用。
 */

/** 固定短枚举项（仅用于 2~3 项封闭枚举）。 */
export interface SegmentOption<V extends string = string> {
  readonly value: V
  readonly label: string
}

/**
 * 2~3 项固定元组：编译期防呆，禁止把可扩展列表（如语言、提供商）塞进横向分段。
 */
export type SegmentOptions<V extends string = string> =
  | readonly [SegmentOption<V>, SegmentOption<V>]
  | readonly [SegmentOption<V>, SegmentOption<V>, SegmentOption<V>]

/** 可扩展选择器项（支持任意数量，配合可搜索列表展示）。 */
export interface SelectOption<V extends string = string> {
  readonly value: V
  readonly label: string
  readonly detail?: string
}

/** 按模型覆盖时的来源徽章：继承自全局 / 当前作用域已覆盖。 */
export type OverrideBadge = "inherited" | "overridden"

/** 所有可交互行共享的布局与状态字段。 */
export interface RowBase {
  readonly id: string
  readonly label: string
  /** 树形缩进层级：0 为顶层，1 为挂在父开关下的子项。 */
  readonly indent?: 0 | 1
  /** 子项是否为同组最后一项，用于决定 `├─` 或 `└─`。 */
  readonly isLastChild?: boolean
  /** 父开关关闭时置灰，视觉自解释「当前不生效」，无需额外文案。 */
  readonly dimmed?: boolean
  /** 作用域来源标记（继承 `↳` / 已覆盖 `*`）。 */
  readonly badge?: OverrideBadge
  /** 按 `r` 重置当前项为默认/继承值。 */
  readonly onReset?: () => void | Promise<void>
}

/** 布尔开关行：原地 `[●]` / `[○]` 切换。 */
export interface ToggleRow extends RowBase {
  readonly kind: "toggle"
  readonly value: boolean
  readonly onToggle: () => void | Promise<void>
}

/** 封闭短枚举（2~3 项）：横向 `A │ B │ C` 原地切换。 */
export interface SegmentRow<V extends string = string> extends RowBase {
  readonly kind: "segment"
  readonly value: V
  readonly options: SegmentOptions<V>
  readonly onChange: (next: V) => void | Promise<void>
}

/** 可扩展枚举（语言/驱动等）：行内 `当前值 ▾`，回车展开可搜索列表。 */
export interface SelectRow<V extends string = string> extends RowBase {
  readonly kind: "select"
  readonly value: V
  readonly display: string
  readonly options: readonly SelectOption<V>[]
  readonly onChange: (next: V) => void | Promise<void>
}

/** 数值步进行：`◀ 值 ▶` 配合 `←/→` 步进、`Enter` 原地输入与实时换算预览。 */
export interface StepperRow extends RowBase {
  readonly kind: "stepper"
  readonly display: string
  readonly preview?: string
  readonly initialEdit: string
  readonly placeholder?: string
  readonly onStep: (delta: -1 | 1) => void | Promise<void>
  readonly parse: (raw: string) => number | undefined
  readonly onCommit: (next: number) => void | Promise<void>
}

/** 文本输入行：`Enter` 原地编辑并内联校验。 */
export interface TextRow extends RowBase {
  readonly kind: "text"
  readonly display: string
  readonly initialEdit: string
  readonly placeholder?: string
  readonly validate?: (raw: string) => string | undefined
  readonly onCommit: (next: string) => void | Promise<void>
}

/** 动作行：`▸` 触发即时动作（如添加项、打开外部编辑器）。 */
export interface ActionRow extends RowBase {
  readonly kind: "action"
  readonly detail?: string
  readonly onRun: () => void | Promise<void>
}

/** 非聚焦分组小标题，用于同页视觉分区。 */
export interface HeaderRow {
  readonly kind: "header"
  readonly id: string
  readonly label: string
}

/** 紧凑图例/提示行（不可聚焦，如解释侧栏或底栏 emoji 含义；支持随父开关置灰）。 */
export interface NoteRow {
  readonly kind: "note"
  readonly id: string
  readonly text: string
  readonly indent?: 0 | 1
  readonly dimmed?: boolean
}

/** 设置页的一行（6 种交互控件 + 分区标题 + 图例提示）。 */
export type SettingsRow =
  | ToggleRow
  | SegmentRow
  | SelectRow
  | StepperRow
  | TextRow
  | ActionRow
  | HeaderRow
  | NoteRow

/** 左侧/顶部的单个分类分页。 */
export interface SettingsTab {
  readonly id: string
  readonly label: string
  readonly rows: readonly SettingsRow[]
}

/** 顶部作用域芯片（如全局默认 / 当前模型 / 已配置模型）。 */
export interface ScopeChip {
  readonly id: string
  readonly label: string
  readonly active: boolean
}

/** 面板右上角版本与更新入口状态。 */
export interface HeaderUpdateBadge {
  readonly label: string
  readonly tone: "muted" | "warning" | "error"
  readonly onTrigger: () => void | Promise<void>
}

/** 单个 `segment` 选项总标签字符宽度上限，超宽说明应换用 `select`。 */
export const MAX_SEGMENT_LABEL_CHARS = 24

/**
 * 输入：设置行。
 * 输出：是否可获得光标聚焦。
 * 预期：仅 `header` 不可聚焦，其余 6 种控件行均可聚焦。
 */
export function isFocusableRow(row: SettingsRow): boolean {
  return row.kind !== "header" && row.kind !== "note"
}

/**
 * 输入：行列表 + 当前索引 + 移动方向（`-1` 上 / `1` 下）。
 * 输出：下一个可聚焦行的索引；若无任何可聚焦行则返回 `-1`。
 * 预期：自动跳过 `header`，到边界夹紧不越界。
 */
export function nextFocusableIndex(
  rows: readonly SettingsRow[],
  current: number,
  delta: -1 | 1,
): number {
  let index = current + delta
  while (index >= 0 && index < rows.length) {
    const row = rows[index]
    if (row !== undefined && isFocusableRow(row)) return index
    index += delta
  }
  if (current >= 0 && current < rows.length) {
    const stay = rows[current]
    if (stay !== undefined && isFocusableRow(stay)) return current
  }
  return rows.findIndex(isFocusableRow)
}

/**
 * 输入：选项数组 + 当前值 + 偏移方向。
 * 输出：循环切换后的新值；选项为空返回 undefined。
 * 预期：支持负向环绕；当前值不在列表中时从首项开始。
 */
export function cycleValue<V extends string>(
  options: readonly { readonly value: V }[],
  current: V,
  delta: -1 | 1,
): V | undefined {
  if (options.length === 0) return undefined
  const index = options.findIndex((item) => item.value === current)
  const start = index === -1 ? 0 : index
  const next = (start + delta + options.length) % options.length
  return options[next]?.value
}

/**
 * 输入：有序数字预设 + 当前值 + 方向。
 * 输出：相邻的预设值（夹紧在首尾）。
 * 预期：当前值落在两个预设之间时，`+1` 取上方最近预设，`-1` 取下方最近预设。
 */
export function stepInPresets(presets: readonly number[], current: number, delta: -1 | 1): number {
  if (presets.length === 0) return current
  if (delta > 0) {
    for (const candidate of presets) {
      if (candidate > current) return candidate
    }
    return presets[presets.length - 1] ?? current
  }
  for (let i = presets.length - 1; i >= 0; i -= 1) {
    const candidate = presets[i]
    if (candidate !== undefined && candidate < current) return candidate
  }
  return presets[0] ?? current
}

/**
 * 输入：当前值 + 方向 + 步长 + 闭区间上下限。
 * 输出：步进并夹紧后的整数。
 */
export function stepLinear(
  current: number,
  delta: -1 | 1,
  step: number,
  min: number,
  max: number,
): number {
  return Math.min(max, Math.max(min, current + delta * step))
}

/**
 * 输入：完整分页树。
 * 输出：契约违规列表（空数组表示全部合规）。
 * 预期：供架构契约测试调用，拦截重复行 ID、空标题、超宽 `segment` 与首字符 emoji。
 */
export function auditSettingsTabs(tabs: readonly SettingsTab[]): readonly string[] {
  const errors: string[] = []
  const tabIds = new Set<string>()
  const emojiStart = /^\p{Extended_Pictographic}/u
  for (const tab of tabs) {
    if (tab.label.trim().length === 0) errors.push(`tab ${tab.id}: empty label`)
    if (tabIds.has(tab.id)) errors.push(`duplicate tab id: ${tab.id}`)
    tabIds.add(tab.id)
    const rowIds = new Set<string>()
    for (const row of tab.rows) {
      if (row.kind === "note") {
        if (row.text.trim().length === 0) errors.push(`tab ${tab.id} note ${row.id}: empty text`)
        if (rowIds.has(row.id)) errors.push(`tab ${tab.id}: duplicate row id ${row.id}`)
        rowIds.add(row.id)
        continue
      }
      if (row.label.trim().length === 0) errors.push(`tab ${tab.id} row ${row.id}: empty label`)
      if (emojiStart.test(row.label.trim())) {
        errors.push(`tab ${tab.id} row ${row.id}: leading emoji is disallowed`)
      }
      if (rowIds.has(row.id)) errors.push(`tab ${tab.id}: duplicate row id ${row.id}`)
      rowIds.add(row.id)
      if (row.kind === "segment") {
        const totalChars = row.options.reduce((sum, opt) => sum + opt.label.length, 0)
        if (totalChars > MAX_SEGMENT_LABEL_CHARS) {
          errors.push(`tab ${tab.id} row ${row.id}: segment labels too wide (${totalChars.toString()})`)
        }
      }
    }
  }
  return errors
}
