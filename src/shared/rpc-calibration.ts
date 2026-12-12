/** 校准系数查询/写入：`model` 是 `providerID/modelID`。 */
/** 校准系数查询入参：`model` 是 `providerID/modelID`。 */
export const CalibrationInputJson = {
  type: "object",
  properties: { model: { type: "string" } },
  required: ["model"],
  additionalProperties: false,
} as const

/** 校准系数的单层快照。 */
export const CalibrationLayerJson = {
  type: "object",
  properties: {
    coefs: { type: "array", items: { type: "number" } },
    samples: { type: "number" },
    emaPrior: { type: "number" },
    emaLearned: { type: "number" },
    biasPrior: { type: "number" },
    biasLearned: { type: "number" },
  },
  required: ["coefs", "samples", "emaPrior", "emaLearned", "biasPrior", "biasLearned"],
  additionalProperties: false,
} as const

/** 校准查询：返回生效系数、来源层、两套误差与两层原始值。 */
export const CalibrationOutputJson = {
  type: "object",
  properties: {
    scope: { type: "string", enum: ["exact", "model", "default"] },
    source: { type: "string", enum: ["learned", "prior"] },
    coefs: { type: "array", items: { type: "number" } },
    samples: { type: "number" },
    emaPrior: { type: "number" },
    emaLearned: { type: "number" },
    biasPrior: { type: "number" },
    biasLearned: { type: "number" },
    model: CalibrationLayerJson,
    exact: CalibrationLayerJson,
  },
  required: ["scope", "source", "coefs", "samples", "emaPrior", "emaLearned", "biasPrior", "biasLearned", "model"],
  additionalProperties: false,
} as const

export const CalibrationSetInputJson = {
  type: "object",
  properties: {
    model: { type: "string" },
    coefs: { type: "array", items: { type: "number" } },
    scope: { type: "string", enum: ["exact", "model"] },
  },
  required: ["model", "coefs", "scope"],
  additionalProperties: false,
} as const

export const CalibrationResetInputJson = {
  type: "object",
  properties: {
    model: { type: "string" },
    scope: { type: "string", enum: ["exact", "model", "all"] },
  },
  required: ["model", "scope"],
  additionalProperties: false,
} as const

/** 单层校准快照。 */
export interface CalibrationLayer {
  readonly coefs: readonly number[]
  readonly samples: number
  readonly emaPrior: number
  readonly emaLearned: number
  readonly biasPrior: number
  readonly biasLearned: number
}

/** 校准查询结果：生效系数 + 来源层 + 两层原始值。 */
export interface CalibrationSnapshot {
  readonly scope: "exact" | "model" | "default"
  readonly source: "learned" | "prior"
  readonly coefs: readonly number[]
  readonly samples: number
  readonly emaPrior: number
  readonly emaLearned: number
  readonly biasPrior: number
  readonly biasLearned: number
  readonly model: CalibrationLayer
  readonly exact?: CalibrationLayer
}
