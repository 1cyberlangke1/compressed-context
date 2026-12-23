import type { Context } from "@opencode/plugin/tui/context"
import { createMemo, For, Show } from "solid-js"

import { resolveMessages } from "../../i18n/index.ts"
import { modelTint, tintAt } from "../../shared/model-color.ts"
import { fieldLayers, layerLabel, summarySegments, type Layer } from "../../shared/model-summary.ts"
import { localeArgument, resolveForModel, type Settings } from "../../shared/settings.ts"
import { themeHex } from "../chart/color.ts"
import { usePanelData } from "./data-scoped.ts"

/**
 * 输入：TUI 上下文 + 设置。
 * 输出：侧栏「当前模型设置」分区——两行常驻，不折叠。
 * 预期：第一行是带品牌色的模型名 + 来源标签；第二行按字段来源上色，
 *       全局灰、同名黄、精确绿。
 */
export function ModelPanel(props: {
  readonly context: Context
  readonly sessionID: string
  readonly settings: Settings
}) {
  const theme = props.context.theme
  const copy = createMemo(() => resolveMessages(localeArgument(props.settings.locale)))
  const data = usePanelData({
    context: props.context,
    sessionID: props.sessionID,
    settings: () => props.settings,
    scope: "context",
  })

  /** 当前提示词选中的模型；拿不到时给 undefined。 */
  const current = createMemo(() => props.context.ui.model.current())

  /** 该模型的条目（用于原生窗口）；按会话 location 读取，未同步时回退无参列表。 */
  const entry = createMemo(() => {
    const model = current()
    if (model === undefined) return undefined
    let loc: { readonly directory: string } | undefined
    try {
      loc = props.context.data.session.get(props.sessionID)?.location
    } catch {
      // ignore missing session store in minimal hosts
    }
    if (loc === undefined) {
      try {
        loc = props.context.data.location.default()
      } catch {
        // ignore missing default location in minimal hosts
      }
    }
    const store = props.context.data.location.model
    const scoped = loc !== undefined ? store.list(loc) : undefined
    const list = scoped !== undefined && scoped.length > 0 ? scoped : (store.list() ?? [])
    return list.find(
      (item) =>
        item.providerID === model.providerID &&
        (item.modelID === model.modelID || item.id === model.modelID),
    )
  })

  /** 合并后的设置：精确 > 同名 > 全局（窗口未覆盖时为 auto）。 */
  const scoped = createMemo(() => {
    const model = current()
    return model === undefined
      ? resolveForModel(props.settings, undefined)
      : resolveForModel(props.settings, { providerID: model.providerID, id: model.modelID })
  })

  /** 每个字段来自哪一层。 */
  const layers = createMemo(() => {
    const model = current()
    const models = props.settings.models
    const exactKey = model === undefined ? undefined : `${model.providerID}/${model.modelID}`
    return fieldLayers(
      exactKey !== undefined && Object.hasOwn(models, exactKey) ? models[exactKey] : undefined,
      model !== undefined && Object.hasOwn(models, model.modelID) ? models[model.modelID] : undefined,
    )
  })

  /** 来源标签，例如「全局 + 同名」。 */
  const sourceLabel = createMemo(() => layerLabel(layers(), copy()))

  /** 第二行的片段（文本 + 来源层）。 */
  const segments = createMemo(() =>
    summarySegments({ scoped: scoped(), native: entry()?.limit.context, layers: layers(), copy: copy() }),
  )

  /** 输入：来源层；输出：该层对应的字段颜色。预期：全局灰、同名黄、精确绿。 */
  const colorOf = (layer: Layer) =>
    layer === "exact"
      ? theme.text.feedback.success.base
      : layer === "name"
        ? theme.text.feedback.warning.base
        : theme.text.muted

  /** 模型名；没有时用占位。 */
  const modelName = createMemo(() => {
    const model = current()
    return model === undefined ? copy().modelPanel.noModel : model.modelID
  })

  /** 模型名的颜色序列；未知模型退回主题文字色。 */
  const tint = createMemo(() => {
    const model = current()
    const fallback = [themeHex(theme.text.base, [0xe8, 0xe8, 0xe8])]
    if (model === undefined) return fallback
    return modelTint(model.modelID, model.providerID) ?? fallback
  })

  const chars = createMemo(() => Array.from(modelName()))

  /** 最新一条已完成请求的偏差：正数=估多，负数=估少；没有真实 usage 时不显示。 */
  const estimateText = createMemo(() => {
    const stats = data.stats()
    const estimate = stats?.lastEstimate
    const real = stats?.lastReal
    if (
      estimate === undefined ||
      real === undefined ||
      !Number.isFinite(estimate) ||
      !Number.isFinite(real) ||
      real <= 0
    ) {
      return undefined
    }
    const pct = ((estimate - real) / real) * 100
    if (!Number.isFinite(pct)) return undefined
    const sign = pct > 0 ? "+" : pct < 0 ? "-" : ""
    return `${copy().modelPanel.icons.calibration} ${sign}${Math.abs(pct).toFixed(1)}%`
  })

  return (
    <box flexDirection="column">
      <text>
        <For each={chars()}>
          {(char, index) => (
            <span style={{ fg: tintAt(tint(), index(), chars().length) }}>{char}</span>
          )}
        </For>
        <span style={{ fg: theme.text.muted }}>{`  ${sourceLabel()}`}</span>
      </text>
      <box flexDirection="row" flexWrap="wrap" columnGap={1}>
        <For each={segments()}>
          {(segment) => <text fg={colorOf(segment.layer)}>{segment.text}</text>}
        </For>
        <Show when={estimateText()}>
          {(text) => <text fg={theme.text.muted}>{text()}</text>}
        </Show>
      </box>
    </box>
  )
}

