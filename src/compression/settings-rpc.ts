import type { Plugin } from "@opencode/plugin"

import type { SummaryBlock } from "../shared/blocks.ts"
import { sameLocation } from "../shared/location.ts"
import { ContextRpc, type BlockUpdateResult } from "../shared/rpc.ts"
import {
  loadCacheDropBodies,
  loadCacheHistoryLight,
  recordCacheHistory,
  scheduleLegacyMigration,
} from "./cache-history.ts"
import { editBlock } from "./block-edit.ts"
import { isSessionDeleted } from "./deleted-sessions.ts"
import { isCompactionInFlight } from "./inflight.ts"
import { disableNativeCompaction } from "./native-compaction.ts"
import { activeBlocks, renderAll, renderSummary } from "./render.ts"
import { isBabelSummary, isMarkdownSummary } from "./schema.ts"
import { readSessionSnapshot } from "./session-ownership.ts"
import { recomputeSessionStats } from "./session-stats.ts"
import { parseStats, STATS_KEY } from "../shared/stats.ts"
import { loadState } from "./state.ts"
import { stateStore } from "./state-store.ts"
import { normalizeSettings, resolveSummaryLimits, type ModelIdentity } from "../shared/settings.ts"
import {
  coefsToArray,
  loadCalibrationLayers,
  loadEffectiveCalibration,
  resetCalibration,
  setManualCalibration,
  type ResetScope,
  type WritableScope,
} from "./calibration.ts"
import { DEFAULT_BUCKET_COEFS } from "../shared/tokens.ts"
import { resolveConfigFiles } from "../shared/config-paths.ts"
import { watchConfigFiles } from "./settings-watcher.ts"
import {
  clearConfigCache,
  loadSettings,
  parseServerSettings,
  readStoredWindow,
  saveSettings,
  type ServerSettings,
} from "./settings.ts"

/** 注册句柄的最小结构。 */
export interface Disposable {
  dispose(): Promise<void>
}

/** 输入：RPC 参数；输出：TUI 传来的配置文件层；非法或缺失返回 undefined。 */
function readLayers(input: unknown): readonly string[] | undefined {
  if (typeof input !== "object" || input === null) return undefined
  const value = (input as { readonly layers?: unknown }).layers
  if (!Array.isArray(value)) return undefined
  const layers = value.filter((item): item is string => typeof item === "string" && item.length > 0)
  return layers.length === 0 ? undefined : layers
}

/** 输入：RPC 参数里的 `providerID/modelID`；输出：模型身份；格式不对返回 undefined。 */
function readModel(input: unknown): ModelIdentity | undefined {
  if (typeof input !== "object" || input === null) return undefined
  const value = (input as { readonly model?: unknown }).model
  if (typeof value !== "string") return undefined
  const slash = value.indexOf("/")
  if (slash <= 0 || slash === value.length - 1) return undefined
  return { providerID: value.slice(0, slash), id: value.slice(slash + 1) }
}

/** 输入：RPC 参数；输出：模型 + 系数数组 + 目标层；缺字段或非法返回 undefined。 */
function readCalibrationSet(
  input: unknown,
): {
  readonly model: ModelIdentity
  readonly coefs: readonly number[]
  readonly scope: WritableScope
} | undefined {
  const model = readModel(input)
  if (model === undefined) return undefined
  const record = input as { readonly coefs?: unknown; readonly scope?: unknown }
  if (!Array.isArray(record.coefs)) return undefined
  const coefs = record.coefs.filter((item): item is number => typeof item === "number" && Number.isFinite(item))
  if (coefs.length !== record.coefs.length) return undefined
  if (record.scope !== "exact" && record.scope !== "model") return undefined
  return { model, coefs, scope: record.scope }
}

/** 输入：RPC 参数；输出：模型 + 重置范围；缺字段或非法返回 undefined。 */
function readCalibrationReset(
  input: unknown,
): { readonly model: ModelIdentity; readonly scope: ResetScope } | undefined {
  const model = readModel(input)
  if (model === undefined) return undefined
  const scope = (input as { readonly scope?: unknown }).scope
  if (scope !== "exact" && scope !== "model" && scope !== "all") return undefined
  return { model, scope }
}

/** 设置 RPC 的可选回调。 */
export interface SettingsRpcOptions {  /** 输入：刚保存的设置；输出：无；预期：让 compress 工具的描述与参数跟着摘要格式切换。 */
  readonly onSaved?: (settings: ServerSettings) => Promise<void>
}

/**
 * 输入：会话 ID。
 * 输出：归属校验结果与单次拉取到的会话对象。
 * 预期：查询失败、会话不存在或 location 不同一律返回 owned=false，避免同一 RPC 重复调用 session.get。
 */
async function checkSessionOwnership(
  ctx: Plugin.Context,
  sessionID: string,
): Promise<
  | { readonly owned: true; readonly session: Awaited<ReturnType<Plugin.Context["session"]["get"]>> }
  | { readonly owned: false; readonly exists: boolean }
> {
  // 1 秒内复用同一份快照：TUI 轮询 statsGet 时不再每次都打宿主 RPC。
  const session = await readSessionSnapshot(ctx, sessionID, 1_000)
  if (session === undefined) return { owned: false, exists: false }
  if (!sameLocation(session.location, ctx.location)) return { owned: false, exists: true }
  return { owned: true, session }
}

/**
 * 输入：服务端插件上下文 + 可选保存回调。
 * 输出：注册 settingsGet / settingsSet / blocksGet / cacheHistoryGet / nativeCompactionDisable，并返回注销句柄。
 * 预期：TUI 推来的设置存进 ctx.storage；非法值返回 ok:false；读取时带上最近解析到的原生窗口；
 *       blocksGet 只返回 active 链，cacheHistoryGet 只读轻量键并在后台补写；
 *       保存成功后调用 onSaved，让依赖设置的运行时（工具描述）立刻更新。
 */
export async function registerSettingsRpc(
  ctx: Plugin.Context,
  options?: SettingsRpcOptions,
): Promise<Disposable> {
  const directory = ctx.location.directory
  const configFiles = resolveConfigFiles(directory, undefined)
  const selfSaveRef: { mark?: (filePath: string) => void } = {}
  /** 同一会话同一时刻只跑一次后台补写，避免 TUI 反复刷新叠加历史重建。 */
  const backfills = new Set<string>()

  const rpc = await ctx.rpc.register(ContextRpc, {
    settingsGet: async (input) => {
      const layers = readLayers(input)
      const settings = await loadSettings(ctx, layers)
      const requested = (input as { readonly sessionID?: unknown }).sessionID
      const sessionID = typeof requested === "string" && requested.length > 0 ? requested : undefined
      // 优先返回当前会话模型自己的窗口；拿不到再退回最近一次解析值。
      // 没有 sessionID 时只读全局值——这是设置面板在会话创建前的行为。
      const resolvedWindow = await readStoredWindow(ctx, sessionID)
      return {
        ...settings,
        ...(resolvedWindow === undefined ? {} : { resolvedWindow }),
      }
    },
    settingsSet: async (input) => {
      const layers = readLayers(input)
      const current = await loadSettings(ctx, layers)
      const merged = { ...current, ...(input as Record<string, unknown>) }
      const parsed = parseServerSettings(merged)
      if (parsed === undefined) return { ok: false }
      const next = normalizeSettings(merged)
      try {
        const target = await saveSettings(ctx, next, layers)
        selfSaveRef.mark?.(target)
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
      if (options?.onSaved !== undefined) await options.onSaved(parsed)
      return { ok: true }
    },
    statsGet: async (input) => {
      const sessionID = (input as { readonly sessionID: string }).sessionID
      const ownership = await checkSessionOwnership(ctx, sessionID)
      if (!ownership.owned) return {}
      const previous = parseStats(ownership.session.metadata?.[STATS_KEY])
      // 打开 TUI 是高频只读路径：metadata 已有统计时直接返回，避免每次重读整段会话历史。
      if (previous !== undefined) return { stats: previous }
      const stats = await recomputeSessionStats(ctx, sessionID, {
        previous,
        ...(ownership.session.metadata === undefined ? {} : { metadata: ownership.session.metadata }),
      })
      const resolved = stats ?? previous
      return resolved === undefined ? {} : { stats: resolved }
    },
    blocksGet: async (input) => {
      const sessionID = (input as { readonly sessionID: string }).sessionID
      // 别的实例的会话一律不返回，避免 TUI 读串到别的目录/会话。
      if (!(await checkSessionOwnership(ctx, sessionID)).owned) return { blocks: [] }
      const state = await loadState(ctx.storage, sessionID)
      // 只返回模型实际看到的 active 链；被合并掉的源块不展示。
      const blocks: SummaryBlock[] = activeBlocks(state.blocks, state.pending).map((block) => ({
        id: block.id,
        tier: block.tier,
        height: block.height,
        format: isBabelSummary(block.summary)
          ? "babel"
          : isMarkdownSummary(block.summary)
            ? "markdown"
            : "json",
        title: block.summary.title,
        at: block.at,
        sourceTokens: block.sourceTokens,
        summaryTokens: block.summaryTokens,
        ...(block.sourceBlockIds === undefined ? {} : { sourceBlockIds: [...block.sourceBlockIds] }),
        ...(block.sourceRange === undefined ? {} : { sourceRange: block.sourceRange }),
        body: renderSummary(block.summary),
      }))
      return { blocks }
    },
    blockUpdate: async (input) => {
      const request = input as {
        readonly sessionID: string
        readonly blockID: string
        readonly expectedAt: number
        readonly text: string
      }
      // 归属判断：会话必须属于本实例目录，且没在压缩、没被删。
      const ownership = await checkSessionOwnership(ctx, request.sessionID)
      if (!ownership.owned) {
        return { ok: false, code: ownership.exists ? "foreignSession" : "noSession" }
      }
      if (isSessionDeleted(request.sessionID)) return { ok: false, code: "noSession" }
      if (isCompactionInFlight(request.sessionID)) return { ok: false, code: "compacting" }

      const settings = await loadSettings(ctx)
      // 与压缩时同源：单块上限与整链预算都按当前会话模型窗口折算。
      const limits = resolveSummaryLimits(settings, await readStoredWindow(ctx, request.sessionID))
      const render = {
        showTimeline: settings.showTimeline,
        showBlockTokens: settings.showBlockTokens,
      }
      const store = stateStore(ctx.storage)
      let summaryOverride: string | undefined
      const result = await store.transact<BlockUpdateResult>(request.sessionID, (current) => {
        const outcome = editBlock({
          state: current,
          blockID: request.blockID,
          expectedAt: request.expectedAt,
          text: request.text,
          blockChars: limits.blockChars,
          totalChars: limits.budgetTokens,
          render,
        })
        if (!outcome.ok) {
          return {
            result: {
              ok: false,
              code: outcome.code,
              ...(outcome.a === undefined ? {} : { a: outcome.a }),
              ...(outcome.b === undefined ? {} : { b: outcome.b }),
            },
          }
        }
        summaryOverride = renderAll(outcome.state.blocks, outcome.state.pending, render)
        return { next: outcome.state, result: { ok: true } }
      })
      if (result.ok) {
        await recomputeSessionStats(ctx, request.sessionID, { summaryOverride })
      }
      return result
    },
    cacheHistoryGet: async (input) => {
      const sessionID = (input as { readonly sessionID: string }).sessionID
      const history = await loadCacheHistoryLight(ctx.storage, sessionID)
      // 旧格式在后台完整拆表；TUI 只读轻量键，绝不为打开面板同步解析 300MB 级对象。
      const migrating =
        history.samples.length === 0 && scheduleLegacyMigration(ctx.storage, sessionID)
      // 没有历史时后台补写一次，不阻塞本次 RPC；后续刷新即可看到。
      if (history.samples.length === 0 && !backfills.has(sessionID)) {
        backfills.add(sessionID)
        void recordCacheHistory(ctx, sessionID).finally(() => {
          backfills.delete(sessionID)
        })
      }
      return {
        samples: history.samples,
        drops: history.drops,
        ...(migrating ? { migrating: true } : {}),
      }
    },
    cacheDropBodiesGet: async (input) => {
      const request = input as { readonly sessionID: string; readonly messageID: string }
      const bodies = await loadCacheDropBodies(ctx.storage, request.sessionID, request.messageID)
      return bodies ?? {}
    },
    nativeCompactionDisable: async (input) => {
      const path = (input as { readonly path: string }).path
      return disableNativeCompaction(path)
    },
    calibrationGet: async (input) => {
      const model = readModel(input)
      const prior = coefsToArray(DEFAULT_BUCKET_COEFS)
      if (model === undefined) {
        return {
          scope: "default" as const,
          source: "prior" as const,
          coefs: prior,
          samples: 0,
          emaPrior: 0,
          emaLearned: 0,
          biasPrior: 0,
          biasLearned: 0,
          model: { coefs: prior, samples: 0, emaPrior: 0, emaLearned: 0, biasPrior: 0, biasLearned: 0 },
        }
      }
      const effective = await loadEffectiveCalibration(ctx.storage, model)
      const layers = await loadCalibrationLayers(ctx.storage, model)
      /** 输入：单层状态；输出：RPC 用的最小快照。 */
      const layer = (state: typeof layers.model): {
        coefs: readonly number[]
        samples: number
        emaPrior: number
        emaLearned: number
        biasPrior: number
        biasLearned: number
      } => ({
        coefs: [...state.coefs],
        samples: state.samples,
        emaPrior: state.emaPrior,
        emaLearned: state.emaLearned,
        biasPrior: state.biasPrior ?? 0,
        biasLearned: state.biasLearned ?? 0,
      })
      return {
        scope: effective.scope,
        source: effective.source,
        coefs: coefsToArray(effective.coefs),
        samples: effective.state.samples,
        emaPrior: effective.state.emaPrior,
        emaLearned: effective.state.emaLearned,
        biasPrior: effective.state.biasPrior ?? 0,
        biasLearned: effective.state.biasLearned ?? 0,
        model: layer(layers.model),
        ...(layers.exact === undefined ? {} : { exact: layer(layers.exact) }),
      }
    },
    calibrationSet: async (input) => {
      const parsed = readCalibrationSet(input)
      if (parsed === undefined) return { ok: false, error: "invalid coefficient" }
      const ok = await setManualCalibration(ctx.storage, parsed.model, parsed.coefs, parsed.scope)
      return ok ? { ok: true } : { ok: false, error: "coefficient out of range" }
    },
    calibrationReset: async (input) => {
      const request = readCalibrationReset(input)
      if (request === undefined) return { ok: false, error: "invalid scope" }
      await resetCalibration(ctx.storage, request.model, request.scope)
      return { ok: true }
    },
  })

  const watcher = watchConfigFiles({
    files: configFiles,
    onChange: async () => {
      clearConfigCache()
      try {
        const settings = await loadSettings(ctx)
        const parsed = parseServerSettings(settings)
        if (parsed !== undefined && options?.onSaved !== undefined) {
          await options.onSaved(parsed)
        }
        const resolvedWindow = await readStoredWindow(ctx)
        void (rpc as { events: { emit(name: string, data: unknown): Promise<void> } }).events
          .emit("settingsUpdated", {
            ...settings,
            ...(resolvedWindow === undefined ? {} : { resolvedWindow }),
          })
          .catch(() => undefined)
      } catch {
        // 读取失败时不报错
      }
    },
  })
  selfSaveRef.mark = (filePath) => {
    watcher.markSelfSaved(filePath)
  }

  return {
    dispose: async () => {
      watcher.dispose()
      await rpc.dispose()
    },
  }
}



