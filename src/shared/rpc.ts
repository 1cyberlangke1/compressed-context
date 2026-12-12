import type { Rpc } from "@opencode/plugin/rpc"

import type { SummaryBlock } from "./blocks.ts"
import type { CacheSample } from "./cache.ts"
import type { CacheDrop, CacheDropBodies } from "./cache-drops.ts"
import type { BlockUpdateResult, EditBlockErrorCode } from "./rpc-blocks.ts"
import type { CalibrationLayer, CalibrationSnapshot } from "./rpc-calibration.ts"
import type { Settings } from "./settings.ts"
import type { ContextStats } from "./stats.ts"
import { OkJson } from "./rpc-common.ts"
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
import {
  CalibrationInputJson,
  CalibrationOutputJson,
  CalibrationResetInputJson,
  CalibrationSetInputJson,
} from "./rpc-calibration.ts"
import { SessionInputJson } from "./rpc-common.ts"
import { SettingsGetInputJson, SettingsInputJson, SettingsOutputJson } from "./rpc-settings.ts"
import { StatsOutputJson } from "./rpc-stats.ts"

export type { BlockUpdateResult, EditBlockErrorCode }
export type { CalibrationLayer, CalibrationSnapshot }
/** 原生压缩写配置：TUI 只传路径，jsonc-parser 留在服务端。 */
const NativeCompactionDisableInputJson = {
  type: "object",
  properties: { path: { type: "string" } },
  required: ["path"],
  additionalProperties: false,
} as const

const NativeCompactionDisableOutputJson = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    error: { type: "string" },
  },
  required: ["ok"],
  additionalProperties: false,
} as const

/**
 * TUI 与服务端共用的设置 / 面板 RPC。
 *
 * 用字面量而不是 `Rpc.define(...)`：`define` 只做「错误名不能以 rpc. 开头」的运行时校验
 * 并把入参原样返回。改成纯字面量后 TUI 产物不再需要运行时导入 `@opencode/plugin/rpc`
 * （该模块不在宿主的运行时模块表里，npm 安装后无法解析）。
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
    nativeCompactionDisable: {
      input: NativeCompactionDisableInputJson,
      output: NativeCompactionDisableOutputJson,
    },
    calibrationGet: { input: CalibrationInputJson, output: CalibrationOutputJson },
    calibrationSet: { input: CalibrationSetInputJson, output: OkJson },
    calibrationReset: { input: CalibrationResetInputJson, output: OkJson },
  },
  events: {
    settingsUpdated: { schema: SettingsOutputJson },
  },
}

/** 服务端设置读取结果。 */
export interface ContextSettingsResult extends Settings {
  readonly resolvedWindow?: number
}

/** TUI 侧对 ContextRpc 的类型化视图。 */
export interface ContextRpcClient {
  settingsGet(
    input: { readonly sessionID?: string; readonly layers?: readonly string[] },
    options?: { readonly location?: { readonly directory: string } },
  ): Promise<ContextSettingsResult>
  settingsSet(
    input: Settings & { readonly layers?: readonly string[] },
    options?: { readonly location?: { readonly directory: string } },
  ): Promise<{ readonly ok: boolean; readonly error?: string }>
  statsGet(
    input: { readonly sessionID: string },
    options?: { readonly location?: { readonly directory: string } },
  ): Promise<{ readonly stats?: ContextStats }>
  blocksGet(
    input: { readonly sessionID: string },
    options?: { readonly location?: { readonly directory: string } },
  ): Promise<{ readonly blocks: readonly SummaryBlock[] }>
  blockUpdate(
    input: {
      readonly sessionID: string
      readonly blockID: string
      readonly expectedAt: number
      readonly text: string
    },
    options?: { readonly location?: { readonly directory: string } },
  ): Promise<BlockUpdateResult>
  cacheHistoryGet(
    input: { readonly sessionID: string },
    options?: { readonly location?: { readonly directory: string } },
  ): Promise<{
    readonly samples: readonly CacheSample[]
    readonly drops: readonly CacheDrop[]
    readonly migrating?: boolean
  }>
  cacheDropBodiesGet(
    input: { readonly sessionID: string; readonly messageID: string },
    options?: { readonly location?: { readonly directory: string } },
  ): Promise<CacheDropBodies>
  nativeCompactionDisable(
    input: {
      readonly path: string
    },
    options?: { readonly location?: { readonly directory: string } },
  ): Promise<{ readonly ok: boolean; readonly error?: string }>
  calibrationGet(
    input: { readonly model: string },
    options?: { readonly location?: { readonly directory: string } },
  ): Promise<CalibrationSnapshot>
  calibrationSet(
    input: {
      readonly model: string
      readonly coefs: readonly number[]
      readonly scope: "exact" | "model"
    },
    options?: { readonly location?: { readonly directory: string } },
  ): Promise<{ readonly ok: boolean; readonly error?: string }>
  calibrationReset(
    input: { readonly model: string; readonly scope: "exact" | "model" | "all" },
    options?: { readonly location?: { readonly directory: string } },
  ): Promise<{ readonly ok: boolean; readonly error?: string }>
  readonly events: {
    on(
      name: "settingsUpdated",
      handler: (event: { readonly data: ContextSettingsResult }) => void,
    ): () => void
  }
}

/** 输入：带 rpc 方法的 TUI client；输出：类型化 RPC 客户端。 */
export function contextRpc(client: {
  rpc(definition: Rpc.PortableDefinition): unknown
}): ContextRpcClient {
  return client.rpc(ContextRpc) as ContextRpcClient
}

/** 输入：TUI 上下文；输出：RPC 路由选项。预期：带 location 让请求打到会话所属实例。 */
export function rpcLocation(context: {
  readonly location?: { readonly directory: string } | undefined
}): {
  readonly location?: { readonly directory: string }
} | undefined {
  return context.location === undefined ? undefined : { location: { directory: context.location.directory } }
}
