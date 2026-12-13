/**
 * 输入：无（桶文件，只转发）。
 * 输出：校准的全部公开符号与类型，与拆分前 `calibration.ts` 的导出面完全一致。
 * 预期：既有调用方与测试 import 本文件即可，不感知内部模块拆分。
 * 实现分布：types（类型/键/解析/先验）/store（缓存与落盘合并、生效判定与加载）/
 * learn（RLS 观测学习、手填与重置）。
 */
export {
  CALIBRATION_PREFIX,
  DEFAULT_CALIBRATION,
  MODEL_CALIBRATION_PREFIX,
  SAFETY_DECAY,
  SAFETY_EPS,
  SIGMA_FLOOR_TOKENS,
  SIGMA_REL,
  UCB_Z,
  UNDER_WEIGHT,
  arrayToCoefs,
  calibrationKey,
  coefsToArray,
  createPrefixAnchor,
  deltaFromAnchor,
  fingerprintOfBuckets,
  modelCalibrationKey,
  normalizeModelName,
  parseCalibration,
  prefixFingerprint,
  quadraticForm,
  safetyFactorOf,
  type CalibrationLayers,
  type CalibrationSample,
  type CalibrationScope,
  type CalibrationState,
  type EffectiveCalibration,
  type PrefixAnchor,
  type ResetScope,
  type WritableScope,
} from "./calibration-types.ts"
export {
  anchorModelKey,
  baseCoefsOf,
  calibrationCoefs,
  clearPrefixAnchor,
  clearPrefixAnchorsForModel,
  effectiveCoefsOf,
  estimateAnchoredUpperBound,
  estimateTokenUpperBound,
  flushCalibration,
  loadCalibration,
  loadCalibrationLayers,
  loadEffectiveCalibration,
  loadPrefixAnchor,
  predictUcb,
  rememberPrefixAnchor,
} from "./calibration-store.ts"
export {
  applyObservation,
  isCoefArrayInRange,
  recordCalibration,
  resetCalibration,
  setManualCalibration,
} from "./calibration-learn.ts"
