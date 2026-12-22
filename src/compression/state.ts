/**
 * 输入：调用方 import 本模块。
 * 输出：压缩状态相关的全部公开导出（与拆分前一致）。
 * 预期：具体实现在 `./state/` 子模块，本文件仅作兼容编排层。
 */
export { loadState, forgetStateCache, rememberStateCache, saveState } from "./state/cache.ts"
export { parseState } from "./state/parse.ts"
export {
  carryPendingCorrections,
  clearPhase,
  commitPending,
  commitPendingCorrections,
  dropPending,
  expireStalePending,
  retryPending,
  withPending,
} from "./state/transitions.ts"
export {
  MAX_DISTILL_ROUNDS,
  MAX_TIER,
  PENDING_TIMEOUT_MS,
  STATE_PREFIX,
  contiguousRange,
  nextBlockId,
  nextOrder,
  sourceIdsOf,
  stateKey,
  type Block,
  type BlockCorrection,
  type CompactionPhase,
  type State,
  type StorageLike,
  type Tier,
} from "./state/types.ts"
