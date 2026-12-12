/**
 * 缓存突变记录的类型与上限常量。
 *
 * 输入：无（纯类型与常量定义）。
 * 输出：`CacheDrop` 及组成它的子类型、结构树常量。
 * 预期：与持久化记录的形状一一对应；旧记录缺字段时由解析层补齐或缺省。
 */

/** 触发这次请求的用途；与宿主的 `SessionRequestKind` 对齐。 */
export type CacheRequestKind = "primary" | "compaction" | "title" | "generate" | "unknown"

/** 断点归类；`append`/`none` 表示前缀没有变，掉缓存与本地报文无关。 */
export type CacheDropCause =
  | "system"
  | "tools"
  | "params"
  | "history"
  | "window"
  | "append"
  | "none"
  | "unknown"

/** 首个差异的位置与两侧原文。 */
export interface CacheDropBreak {
  /** 段标识：顶层标量是字段名（`system`），数组是 `字段名[下标]`（`messages[7]`）。 */
  readonly segment: string
  /** 段内字符偏移（按 Unicode 码点计）。 */
  readonly offset: number
  /** 上一轮断点附近的原文。 */
  readonly before: string
  /** 这一轮断点附近的原文。 */
  readonly after: string
}

/** 请求结构里的一段；只存标识与字符数，便于在面板里展示「原始请求」的骨架。 */
export interface CacheDropSegment {
  readonly key: string
  readonly chars: number
}

/** 断点所在段的原始文本；超出上限时截断并标记。 */
export interface CacheDropRequest {
  readonly segment: string
  readonly text: string
  readonly truncated: boolean
}

/**
 * 每条突变记录保存的完整请求原文。
 * 旧记录没有这两个字段，面板退回截断的 `request` / `tree`。
 * 完整报文不截断；记录随 `appendCacheDrop` 的 maxRecords 一起 LRU 淘汰。
 */
export interface CacheDropBodies {
  /** 当前请求的完整报文。 */
  readonly body?: string
  /** 上一条请求的完整报文。 */
  readonly previousBody?: string
}

/** 一条缓存突变记录。 */
export interface CacheDrop {
  /** 本条样本 ID；primary 是 assistant messageID，其它请求是 `kind:时间`。 */
  readonly messageID: string
  readonly at: number
  /** 请求用途；旧记录没有这个字段。 */
  readonly kind?: CacheRequestKind
  readonly model?: string
  readonly prevMessageID: string
  readonly prompt: number
  readonly hit: number
  readonly hitRate: number
  readonly prevPrompt: number
  readonly prevHit: number
  readonly prevHitRate: number
  /** 命中率跌幅，单位是百分点。 */
  readonly dropPp: number
  readonly cause: CacheDropCause
  readonly breakPoint?: CacheDropBreak
  /** 只追加时新增的尾部段；用于面板展示后缀变化。 */
  readonly appended?: CacheDropBreak
  /** 当前请求的结构轮廓。 */
  readonly outline?: readonly CacheDropSegment[]
  /** 当前请求的 JSON 层级结构树；旧记录没有。 */
  readonly tree?: readonly CacheDropNode[]
  /** 断点段的原始文本（截断）。 */
  readonly request?: CacheDropRequest
  /** 完整请求原文；随记录一起按 maxRecords LRU 淘汰。 */
  readonly bodies?: CacheDropBodies
}

/** 请求结构树的一个节点；只存键名、字符数、可选子节点和叶子的少量原文。 */
export interface CacheDropNode {
  readonly key: string
  readonly chars: number
  /** 叶子节点的原文（截断）；对象/数组节点没有。 */
  readonly text?: string
  /** `text` 是否是截断后的。 */
  readonly truncated?: boolean
  readonly children?: readonly CacheDropNode[]
}

/** 树最多保留的节点数，防止超大请求把记录撑爆。 */
export const TREE_MAX_NODES = 200
/** 树最多展开的 JSON 层级。 */
export const TREE_MAX_DEPTH = 4
/** 单个叶子最多存多少字符的原文。 */
export const NODE_TEXT_MAX_CHARS = 600
/** 整棵树最多存多少字符的叶子原文。 */
export const TREE_TEXT_BUDGET = 8_000
/** 原始请求片段最多存这么多码点，避免 100 条记录撑爆 storage。 */
export const REQUEST_TEXT_MAX_CHARS = 2_400
