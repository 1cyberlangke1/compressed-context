import type { DialogSelectOption } from "@opencode/plugin/tui/context"

import type { Messages } from "../../i18n/index.ts"
import { formatTokens } from "../../shared/format.ts"
import {
  resolveForModel,
  type ModelIdentity,
  type ModelOverride,
  type ScopedSettings,
  type Settings,
} from "../../shared/settings.ts"

/** 模型选择器里的一项：只带渲染需要的信息。 */
export interface ModelEntry {
  readonly providerID: string
  readonly id: string
  readonly name: string
  readonly limit: number
}

/** 选择器的值就是配置里的键：`provider/id` 或单独的 `id`。 */
interface PickerValue {
  readonly key: string
}

/** 输入：模型身份；输出：配置键。预期：`providerID/modelID`。 */
export function modelKey(model: ModelIdentity): string {
  return `${model.providerID}/${model.id}`
}

/** 输入：配置键；输出：是否精确键。预期：含 `/` 即精确，否则只按模型名。 */
export function isExactKey(key: string): boolean {
  return key.includes("/")
}

/** 输入：模型列表；输出：去重后的条目，保持原顺序。 */
export function toEntries(models: readonly ModelEntry[]): readonly ModelEntry[] {
  const seen = new Set<string>()
  const result: ModelEntry[] = []
  for (const model of models) {
    const key = modelKey(model)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(model)
  }
  return result
}

/** 输入：条目里的模型名；输出：提供该模型的提供商个数。 */
export function providerCount(entries: readonly ModelEntry[], id: string): number {
  return new Set(entries.filter((entry) => entry.id === id).map((entry) => entry.providerID)).size
}

/** 输入：模型名；输出：该名下的条目（用于算窗口）。 */
function entriesByName(entries: readonly ModelEntry[], id: string): readonly ModelEntry[] {
  return entries.filter((entry) => entry.id === id)
}

/**
 * 输入：模型条目 + 现有覆盖 + 当前模型键 + 文案。
 * 输出：选择器选项。
 * 预期：当前模型 → 已配置的精确项 → 其余精确项 → 已配置的模型名项 → 其余模型名项；
 *       同一模型不会只出现一次，精确项与模型名项是两条不同的配置。
 */
export function buildPickerOptions(input: {
  readonly entries: readonly ModelEntry[]
  readonly overrides: Readonly<Record<string, ModelOverride>>
  readonly currentKey: string | undefined
  readonly copy: Messages
}): readonly DialogSelectOption<PickerValue>[] {
  const { entries, overrides, currentKey, copy } = input
  const exact = entries.map((entry) => {
    const key = modelKey(entry)
    return {
      key,
      title: `[${entry.providerID}]${entry.id}`,
      footer: `${entry.name} · ${formatTokens(entry.limit)}`,
      configured: Object.hasOwn(overrides, key) && overrides[key] !== undefined,
      isCurrent: key === currentKey,
    }
  })

  const ids = [...new Set(entries.map((entry) => entry.id))]
  // 每个模型名都出一行「仅模型名」：只有一个提供商时它和精确项等价，但以后加了提供商不用再改配置。
  const nameOnly = ids.map((id) => ({ id, providers: providerCount(entries, id) })).map((item) => ({
      key: item.id,
      title: copy.settings.modelPickerNameOnly(item.providers),
      footer: item.id,
      configured: Object.hasOwn(overrides, item.id) && overrides[item.id] !== undefined,
      isCurrent: item.id === currentKey,
    }))

  const rank = (item: { configured: boolean; isCurrent: boolean }, group: number): number => {
    if (item.isCurrent) return 0
    if (item.configured) return 1
    return 2 + group
  }

  const ordered = [
    ...exact.map((item) => ({ item, rank: rank(item, 0) })),
    ...nameOnly.map((item) => ({ item, rank: rank(item, 1) })),
  ]
    .toSorted((left, right) => left.rank - right.rank)
    .map(({ item }) => ({
      title: item.title,
      value: { key: item.key },
      footer: item.configured ? `${item.footer} · ${copy.settings.modelConfigured}` : item.footer,
      ...(item.isCurrent ? { description: copy.settings.modelCurrent } : {}),
    }))

  return ordered
}

function splitExactKey(key: string): readonly [string, string] | undefined {
  const slash = key.indexOf("/")
  return slash >= 0 ? [key.slice(0, slash), key.slice(slash + 1)] : undefined
}

/**
 * 输入：全局设置 + 键。
 * 输出：该键对应的合并设置。
 * 预期：精确键按 provider 拆分；模型名键用空 provider 只命中名称级。
 */
export function resolveScoped(settings: Settings, key: string): ScopedSettings {
  const exact = splitExactKey(key)
  return exact !== undefined
    ? resolveForModel(settings, { providerID: exact[0], id: exact[1] })
    : resolveForModel(settings, { providerID: "", id: key })
}

/** 输入：设置 + 条目；输出：当前模型键；预期：找不到时 undefined。 */
export function currentKeyOf(
  entries: readonly ModelEntry[],
  current: ModelIdentity | undefined,
): string | undefined {
  if (current === undefined) return undefined
  const key = modelKey(current)
  return entries.some((entry) => modelKey(entry) === key) ? key : undefined
}

/** 输入：模型名；输出：该名字下的第一个原生窗口；找不到时 undefined。 */
export function windowOf(entries: readonly ModelEntry[], key: string): number | undefined {
  const exact = splitExactKey(key)
  if (exact !== undefined) {
    return entries.find((entry) => entry.providerID === exact[0] && entry.id === exact[1])?.limit
  }
  return entriesByName(entries, key)[0]?.limit
}
