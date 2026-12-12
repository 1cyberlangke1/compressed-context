import type { Context } from "@opencode/plugin/tui/context"

import type { Messages } from "../../i18n/index.ts"
import { contextRpc, rpcLocation, type CalibrationSnapshot } from "../../shared/rpc.ts"
import type { ModelIdentity } from "../../shared/settings.ts"
import { CoefDialog } from "./dialogs.tsx"
import { BUCKET_NAMES, bucketBand, DEFAULT_BUCKET_COEFS, type BucketName } from "../../shared/tokens.ts"
import type { Flow } from "./model-editor.tsx"

/**
 * 输入：TUI 上下文 + 文案访问器 + 当前模型 + 键展示名。
 * 输出：校准快照读取、页脚摘要与校准编辑入口。
 * 预期：与原 SettingsCommand 内闭包行为一致，失败不抛错。
 */
export function createCalibration(props: {
  readonly context: Context
  readonly copy: () => Messages
  readonly currentModel: () => ModelIdentity | undefined
  readonly keyLabel: (key: string) => string
}) {
  const { copy, currentModel, keyLabel } = props
/**
 * 输入：绝对误差 + 带符号偏差（估算-真实）；输出：带方向的百分比文本。
 * 预期：bias<0 是低估显示 "-"，bias>0 是高估显示 "+"；无误差显示 "--"。
 */
function signedError(error: number, bias: number): string {
  if (error <= 0) return "--"
  const sign = bias < 0 ? "-" : bias > 0 ? "+" : ""
  return `${sign}${(error * 100).toFixed(1)}%`
}

  /** 输入：`provider/model`；输出：该模型的校准快照；RPC 不可用返回 undefined。 */
  const fetchCalibration = async (model: string): Promise<CalibrationSnapshot | undefined> => {
    try {
      return await contextRpc(props.context.client).calibrationGet({ model }, rpcLocation(props.context))
    } catch {
      return undefined
    }
  }

  /** 输入：模型键 + 系数数组 + 目标层；输出：写入是否成功。预期：越界由服务端拒绝。 */
  const writeCalibration = async (
    model: string,
    coefs: readonly number[],
    scope: "exact" | "model",
  ): Promise<boolean> => {
    try {
      const got = await contextRpc(props.context.client).calibrationSet({ model, coefs, scope }, rpcLocation(props.context))
      return got.ok
    } catch {
      return false
    }
  }

  /** 输入：模型键 + 重置范围；输出：无；预期：删掉对应层，回落到下一层或默认值。 */
  const resetCalibrationScope = async (model: string, scope: "exact" | "model"): Promise<void> => {
    try {
      await contextRpc(props.context.client).calibrationReset({ model, scope }, rpcLocation(props.context))
    } catch {
      // server plugin not loaded
    }
  }

  /** 输入：校准快照；输出：菜单右侧摘要；没有记录时显示先验。 */
  const calibrationFooter = (snapshot: CalibrationSnapshot | undefined): string => {
    if (snapshot === undefined) return copy().settings.calibrationUnset
    const prior = snapshot.source === "prior"
    const error = prior ? snapshot.emaPrior : snapshot.emaLearned
    const bias = prior ? snapshot.biasPrior : snapshot.biasLearned
    return `${signedError(error, bias)} · ${snapshot.samples.toString()}`
  }

  /**
   * 输入：无。
   * 输出：back 回上一层，done 结束（输入框已在屏幕上）。
   * 预期：先选层（本提供商 / 全部提供商），再选桶改系数；手改后学习重新证明自己。
   */
  const openCalibration = async (): Promise<Flow> => {
    const model = currentModel()
    if (model === undefined) return "back"
    const key = `${model.providerID}/${model.id}`
    const snapshot = await fetchCalibration(key)
    if (snapshot === undefined) return "back"
    /** 输入：单层快照；输出：`5.9% · 12` 或「未设置」。 */
    const layerText = (layer: CalibrationSnapshot["model"] | undefined): string => {
      if (layer === undefined) return copy().settings.calibrationScopeUnset
      const learned = layer.emaLearned > 0
      const error = learned ? layer.emaLearned : layer.emaPrior
      const bias = learned ? layer.biasLearned : layer.biasPrior
      return `${signedError(error, bias)} · ${layer.samples.toString()}`
    }
    const picked = await props.context.ui.dialog.select<"exact" | "model" | "resetExact" | "resetModel">({
      title: `${copy().settings.calibration} · ${keyLabel(key)}`,
      options: [
        { title: copy().settings.calibrationExactScope, value: "exact", footer: layerText(snapshot.exact) },
        { title: copy().settings.calibrationModelScope, value: "model", footer: layerText(snapshot.model) },
        { title: copy().settings.calibrationResetExact, value: "resetExact" },
        { title: copy().settings.calibrationResetModel, value: "resetModel" },
      ],
    })
    if (picked === undefined) return "back"
    if (picked === "resetExact") {
      await resetCalibrationScope(key, "exact")
      return "back"
    }
    if (picked === "resetModel") {
      await resetCalibrationScope(key, "model")
      return "back"
    }
    const scope = picked
    const layer = scope === "exact" ? snapshot.exact : snapshot.model
    const values = layer?.coefs ?? BUCKET_NAMES.map((name) => DEFAULT_BUCKET_COEFS[name])
    const bucket = await props.context.ui.dialog.select<BucketName>({
      title: `${keyLabel(key)} · ${
        scope === "exact" ? copy().settings.calibrationExactScope : copy().settings.calibrationModelScope
      }`,
      options: BUCKET_NAMES.map((name, index) => ({
        title: copy().settings.calibrationBuckets[name],
        value: name,
        footer: (values[index] ?? 0).toFixed(3),
      })),
    })
    if (bucket === undefined) return "back"
    const index = BUCKET_NAMES.indexOf(bucket)
    const band = bucketBand(bucket)
    props.context.ui.dialog.show(() => (
      <CoefDialog
        context={props.context}
        copy={copy()}
        title={copy().settings.calibrationBuckets[bucket]}
        hint={copy().settings.calibrationHint}
        invalid={copy().settings.calibrationInvalid}
        initial={(values[index] ?? 0).toFixed(3)}
        min={band.lo}
        max={band.hi}
        onConfirm={(value) => {
          const next = [...values]
          next[index] = value
          void writeCalibration(key, next, scope)
        }}
      />
    ))
    return "done"
  }

  return { fetchCalibration, calibrationFooter, openCalibration }
}
