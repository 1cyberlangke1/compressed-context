import type { Rpc } from "@opencode/plugin/rpc"

import type { SummaryBlock } from "./blocks.ts"
import type { CacheSample } from "./cache.ts"
import type { CacheDrop, CacheDropBodies } from "./cache-drops.ts"
import type { BlockUpdateResult, EditBlockErrorCode, EditBlockMode } from "./rpc-blocks.ts"
import type { Settings } from "./settings.ts"
import type { ContextStats } from "./stats.ts"
import {
  BlockUpdateInputJson,
  BlockUpdateOutputJson,
  BlocksOutputJson,
} from "./rpc-blocks.ts"
import {
  CacheDropBodiesInputJson,
  CacheDropBodiesOutputJson,
  CacheHistoryOutputJson,
} from "./rpc-cache.ts"
import { SettingsGetInputJson, SettingsInputJson, SettingsOutputJson } from "./rpc-settings.ts"

export type { BlockUpdateResult, EditBlockErrorCode, EditBlockMode }

const OkJson = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    error: { type: "string" },
  },
  required: ["ok"],
  additionalProperties: false,
} as const

/** 需要明确指定会话的只读查询。 */
const SessionInputJson = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  required: ["sessionID"],
  additionalProperties: false,
} as const

const ContextStatsJson = {
  type: "object",
  properties: {
    system: { type: "number" },
    tools: { type: "number" },
    tool: { type: "number" },
    text: { type: "number" },
    recent: { type: "number" },
    summaries: { type: "number" },
    media: { type: "number" },
    estimatedTotal: { type: "number" },
    at: { type: "number" },
    lastEstimate: { type: "number" },
    lastReal: { type: "number" },
  },
  required: ["system", "tools", "tool", "text", "recent", "summaries", "media", "estimatedTotal", "at"],
  additionalProperties: false,
} as const

const StatsOutputJson = {
  type: "object",
  properties: {
    stats: ContextStatsJson,
  },
  additionalProperties: false,
} as const

/** 压缩实时进度负载（服务端 → TUI）。 */
export interface CompactionProgressPayload {
  readonly sessionID: string
  readonly active: boolean
  readonly kind: "fold" | "merge"
  readonly fromTier: number
  readonly toTier: number
  readonly sourceCount: number
  readonly stageIndex: number
  readonly estimatedStages: number
  readonly completedStages: number
  readonly stageStartedAt: number
  readonly startedAt: number
  readonly updatedAt: number
  readonly note?: string
}

/** 历史索引迁移实时进度负载（服务端 → TUI）。 */
export interface MigrationProgressPayload {
  readonly active: boolean
  readonly total: number
  readonly migrated: number
  readonly failed: number
  readonly startedAt: number
  readonly updatedAt: number
  readonly done: boolean
}

/** 统一分组侧边进度条的任务分组类别。 */
export type ProgressGroupKind = "compaction" | "indexing" | "model" | "migration" | "search"

/** 统一分组实时进度项负载（服务端 → TUI）。 */
export interface ProgressGroupPayload {
  readonly id: string
  readonly group: ProgressGroupKind
  readonly label: string
  readonly badge: string
  readonly ratio: number
  readonly active: boolean
  readonly startedAt: number
  readonly updatedAt: number
  readonly seq?: number
  readonly sessionID?: string
}

const EmptyObjectJson = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const

const CompactionProgressJson = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    active: { type: "boolean" },
    kind: { type: "string", enum: ["fold", "merge"] },
    fromTier: { type: "number", minimum: 0 },
    toTier: { type: "number", minimum: 0 },
    sourceCount: { type: "number", minimum: 0 },
    stageIndex: { type: "number", minimum: 0 },
    estimatedStages: { type: "number", minimum: 1 },
    completedStages: { type: "number", minimum: 0 },
    stageStartedAt: { type: "number" },
    startedAt: { type: "number" },
    updatedAt: { type: "number" },
    note: { type: "string" },
  },
  required: [
    "sessionID",
    "active",
    "kind",
    "fromTier",
    "toTier",
    "sourceCount",
    "stageIndex",
    "estimatedStages",
    "completedStages",
    "stageStartedAt",
    "startedAt",
    "updatedAt",
  ],
  additionalProperties: false,
} as const

const CompactionProgressGetOutputJson = {
  type: "object",
  properties: {
    progress: CompactionProgressJson,
  },
  additionalProperties: false,
} as const

const MigrationProgressJson = {
  type: "object",
  properties: {
    active: { type: "boolean" },
    total: { type: "number", minimum: 0 },
    migrated: { type: "number", minimum: 0 },
    failed: { type: "number", minimum: 0 },
    startedAt: { type: "number" },
    updatedAt: { type: "number" },
    done: { type: "boolean" },
  },
  required: ["active", "total", "migrated", "failed", "startedAt", "updatedAt", "done"],
  additionalProperties: false,
} as const

const MigrationProgressGetOutputJson = {
  type: "object",
  properties: {
    progress: MigrationProgressJson,
  },
  additionalProperties: false,
} as const

const ProgressGroupJson = {
  type: "object",
  properties: {
    id: { type: "string" },
    group: { type: "string", enum: ["compaction", "indexing", "model", "migration", "search"] },
    label: { type: "string" },
    badge: { type: "string" },
    ratio: { type: "number", minimum: 0, maximum: 1 },
    active: { type: "boolean" },
    startedAt: { type: "number" },
    updatedAt: { type: "number" },
    seq: { type: "number" },
    sessionID: { type: "string" },
  },
  required: ["id", "group", "label", "badge", "ratio", "active", "startedAt", "updatedAt"],
  additionalProperties: false,
} as const

const GroupProgressGetOutputJson = {
  type: "object",
  properties: {
    items: { type: "array", items: ProgressGroupJson },
  },
  required: ["items"],
  additionalProperties: false,
} as const

/** 原生压缩写配置：TUI 只传路径，jsonc-parser 留在服务端。 */
const NativeCompactionDisableInputJson = {
  type: "object",
  properties: { path: { type: "string" } },
  required: ["path"],
  additionalProperties: false,
} as const

/**
 * TUI 与服务端共用的设置 / 面板 / 实时进度 RPC。
 */
export const ContextRpc: Rpc.PortableDefinition = {
  id: "compressed-context",
  methods: {
    settingsGet: { input: SettingsGetInputJson, output: SettingsOutputJson },
    settingsSet: { input: SettingsInputJson, output: OkJson },
    statsGet: { input: SessionInputJson, output: StatsOutputJson },
    blocksGet: { input: SessionInputJson, output: BlocksOutputJson },
    blockUpdate: { input: BlockUpdateInputJson, output: BlockUpdateOutputJson },
    cacheHistoryGet: { input: SessionInputJson, output: CacheHistoryOutputJson },
    cacheDropBodiesGet: { input: CacheDropBodiesInputJson, output: CacheDropBodiesOutputJson },
    compactionProgressGet: { input: SessionInputJson, output: CompactionProgressGetOutputJson },
    migrationProgressGet: { input: EmptyObjectJson, output: MigrationProgressGetOutputJson },
    groupProgressGet: { input: EmptyObjectJson, output: GroupProgressGetOutputJson },
    nativeCompactionDisable: {
      input: NativeCompactionDisableInputJson,
      output: OkJson,
    },
  },
  events: {
    settingsUpdated: { schema: SettingsOutputJson },
    compactionProgress: { schema: CompactionProgressJson },
    migrationProgress: { schema: MigrationProgressJson },
    groupProgress: { schema: ProgressGroupJson },
  },
}

/** 服务端设置读取结果。 */
export interface ContextSettingsResult extends Settings {
  readonly resolvedWindow?: number
}

interface RpcLocationRef {
  readonly directory: string
  readonly workspaceID?: string
}

interface RpcCallOptions {
  readonly location?: RpcLocationRef
}
interface OkResult {
  readonly ok: boolean
  readonly error?: string
}

/** TUI 侧对 ContextRpc 的类型化视图。 */
export interface ContextRpcClient {
  settingsGet(
    input: { readonly sessionID?: string; readonly layers?: readonly string[] },
    options?: RpcCallOptions,
  ): Promise<ContextSettingsResult>
  settingsSet(
    input: Settings & { readonly layers?: readonly string[] },
    options?: RpcCallOptions,
  ): Promise<OkResult>
  statsGet(input: { readonly sessionID: string }, options?: RpcCallOptions): Promise<{ readonly stats?: ContextStats }>
  blocksGet(
    input: { readonly sessionID: string },
    options?: RpcCallOptions,
  ): Promise<{ readonly blocks: readonly SummaryBlock[] }>
  blockUpdate(
    input: {
      readonly sessionID: string
      readonly blockID: string
      readonly expectedAt: number
      readonly text: string
      readonly mode?: EditBlockMode
    },
    options?: RpcCallOptions,
  ): Promise<BlockUpdateResult>
  cacheHistoryGet(
    input: { readonly sessionID: string },
    options?: RpcCallOptions,
  ): Promise<{
    readonly samples: readonly CacheSample[]
    readonly drops: readonly CacheDrop[]
    readonly migrating?: boolean
  }>
  cacheDropBodiesGet(
    input: { readonly sessionID: string; readonly messageID: string },
    options?: RpcCallOptions,
  ): Promise<CacheDropBodies>
  compactionProgressGet(
    input: { readonly sessionID: string },
    options?: RpcCallOptions,
  ): Promise<{ readonly progress?: CompactionProgressPayload }>
  migrationProgressGet(
    input: Record<string, never>,
    options?: RpcCallOptions,
  ): Promise<{ readonly progress?: MigrationProgressPayload }>
  groupProgressGet(
    input: Record<string, never>,
    options?: RpcCallOptions,
  ): Promise<{ readonly items: readonly ProgressGroupPayload[] }>
  nativeCompactionDisable(input: { readonly path: string }, options?: RpcCallOptions): Promise<OkResult>
  readonly events: {
    on(
      name: "settingsUpdated",
      handler: (event: { readonly data: ContextSettingsResult }) => void,
    ): () => void
    on(
      name: "compactionProgress",
      handler: (event: { readonly data: CompactionProgressPayload }) => void,
    ): () => void
    on(
      name: "migrationProgress",
      handler: (event: { readonly data: MigrationProgressPayload }) => void,
    ): () => void
    on(
      name: "groupProgress",
      handler: (event: { readonly data: ProgressGroupPayload }) => void,
    ): () => void
  }
}

/** 输入：带 rpc 方法的 TUI client；输出：类型化 RPC 客户端。 */
export function contextRpc(client: {
  rpc(definition: Rpc.PortableDefinition): unknown
}): ContextRpcClient {
  return client.rpc(ContextRpc) as ContextRpcClient
}

interface RpcLocationContextLike {
  readonly location?: { readonly directory?: string; readonly workspaceID?: string } | undefined
  readonly data?: {
    readonly session?: {
      readonly get?: (sessionID: string) =>
        | { readonly location?: { readonly directory?: string; readonly workspaceID?: string } | undefined }
        | undefined
    }
  }
}

function toRpcLocation(
  raw: { readonly directory?: string; readonly workspaceID?: string } | undefined,
): RpcLocationRef | undefined {
  if (raw === undefined || typeof raw.directory !== "string" || raw.directory.length === 0) return undefined
  return typeof raw.workspaceID === "string" && raw.workspaceID.length > 0
    ? { directory: raw.directory, workspaceID: raw.workspaceID }
    : { directory: raw.directory }
}

/**
 * 输入：TUI 上下文 + 可选目标会话 ID。
 * 输出：RPC 路由选项。
 * 预期：指定 sessionID 时优先取该会话自己的 location（含 workspaceID），
 *       避免跨目录打开会话（如 `opencode -s <id>`）或切会话时误打到窗口初始目录实例；
 *       未知或未指定时回退到 `context.location`（同样保留 workspaceID）。
 */
export function rpcLocation(
  context: RpcLocationContextLike,
  sessionID?: string,
): RpcCallOptions | undefined {
  if (sessionID !== undefined && sessionID.length > 0) {
    try {
      const sessionLoc = toRpcLocation(context.data?.session?.get?.(sessionID)?.location)
      if (sessionLoc !== undefined) return { location: sessionLoc }
    } catch {
      // 测试替身或未初始化数据层可能缺少 data.session.get；安全回退到 context.location。
    }
  }
  const fallback = toRpcLocation(context.location)
  return fallback === undefined ? undefined : { location: fallback }
}
