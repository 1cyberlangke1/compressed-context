import { basename, isAbsolute, relative, resolve } from "node:path"
import { homedir } from "node:os"

import type { Plugin } from "@opencode/plugin"

import type { SummaryBlock } from "../shared/blocks.ts"
import { sameLocation } from "../shared/location.ts"
import { ContextRpc, type BlockUpdateResult, type EditBlockMode } from "../shared/rpc.ts"
import {
  loadCacheDropBodies,
  loadCacheHistoryLight,
  recordCacheHistory,
  scheduleLegacyMigration,
} from "./cache-history.ts"
import { activeCorrections, applyPendingCorrections } from "./block-correction.ts"
import { editBlock } from "./block-edit.ts"
import { isSessionDeleted } from "./deleted-sessions.ts"
import { isCompactionInFlight } from "./inflight.ts"
import { getCompactionProgress, getGroupProgressList, getMigrationProgress, onCompactionProgress, onGroupProgress, onMigrationProgress } from "./progress.ts"
import { disableNativeCompaction } from "./native-compaction.ts"
import { activeBlocks, renderAll, renderSummary } from "./render.ts"
import { isBabelSummary, isMarkdownSummary } from "./schema.ts"
import { readSessionSnapshot } from "./session-ownership.ts"
import { recomputeSessionStats } from "./session-stats.ts"
import { parseStats, STATS_KEY } from "../shared/stats.ts"
import { loadState } from "./state.ts"
import { stateStore } from "./state-store.ts"
import { normalizeSettings, resolveForModel, resolveSummaryLimits } from "../shared/settings.ts"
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
  let disposed = false
  const isDisposed = (): boolean => disposed
  /** 同一会话同一时刻只跑一次后台补写，避免 TUI 反复刷新叠加历史重建。 */
  const backfills = new Set<string>()

  const rpc = await ctx.rpc.register(ContextRpc, {
    settingsGet: async (input) => {
      const layers = readLayers(input)
      const settings = await loadSettings(ctx, layers)
      const requested = typeof input === "object" && input !== null ? (input as { readonly sessionID?: unknown }).sessionID : undefined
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
      clearConfigCache()
      const current = await loadSettings(ctx, layers)
      const rawInput = input as Record<string, unknown>
      const sanitizedInput =
        typeof rawInput["searchSemanticEndpointUrl"] === "string"
          ? {
              ...rawInput,
              searchSemanticEndpointUrl: rawInput["searchSemanticEndpointUrl"].trim().replace(/\/+$/, ""),
            }
          : rawInput
      const merged = { ...current, ...sanitizedInput }
      const parsed = parseServerSettings(merged)
      if (parsed === undefined) return { ok: false }
      const next = normalizeSettings(merged)
      // 在写盘前先预标记候选配置文件，避免 rename 触发的 fs.watch 抢在 saveSettings 返回前引发多余重载。
      for (const candidate of resolveConfigFiles(directory, layers)) selfSaveRef.mark?.(candidate)
      try {
        const target = await saveSettings(ctx, next, layers)
        selfSaveRef.mark?.(target)
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
      if (!isDisposed() && options?.onSaved !== undefined) await options.onSaved(parsed)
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
        model: ownership.session.model,
      })
      const resolved = stats ?? previous
      return resolved === undefined ? {} : { stats: resolved }
    },
    blocksGet: async (input) => {
      const sessionID = (input as { readonly sessionID: string }).sessionID
      // 别的实例的会话一律不返回，避免 TUI 读串到别的目录/会话。
      if (!(await checkSessionOwnership(ctx, sessionID)).owned) return { blocks: [] }
      const state = await loadState(ctx.storage, sessionID)
      const pendingCorrectionIds = new Set(
        activeCorrections(state.blocks, state.pendingCorrections).map((item) => item.blockID),
      )
      const effectiveBlocks = applyPendingCorrections(state.blocks, state.pendingCorrections).blocks
      // 只返回模型实际看到的 active 链（叠加待合入尾部纠错）；被合并掉的源块不展示。
      const blocks: SummaryBlock[] = activeBlocks(effectiveBlocks, state.pending).map((block) => ({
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
        ...(pendingCorrectionIds.has(block.id) ? { pendingCorrection: true } : {}),
      }))
      return { blocks }
    },
    blockUpdate: async (input) => {
      const request = input as {
        readonly sessionID: string
        readonly blockID: string
        readonly expectedAt: number
        readonly text: string
        readonly mode?: EditBlockMode
      }
      // 归属判断：会话必须属于本实例目录，且没在压缩、没被删。
      const ownership = await checkSessionOwnership(ctx, request.sessionID)
      if (!ownership.owned) {
        return { ok: false, code: ownership.exists ? "foreignSession" : "noSession" }
      }
      if (isSessionDeleted(request.sessionID)) return { ok: false, code: "noSession" }
      if (isCompactionInFlight(request.sessionID)) return { ok: false, code: "compacting" }

      const settings = resolveForModel(await loadSettings(ctx), ownership.session.model)
      // 与压缩时同源：单块上限与整链预算都按当前会话模型窗口与 contextLimit 折算。
      const rawWindow = await readStoredWindow(ctx, request.sessionID)
      const modelLimit =
        typeof settings.contextLimit === "number" && Number.isFinite(settings.contextLimit) && settings.contextLimit > 0
          ? settings.contextLimit
          : undefined
      const effectiveWindow =
        modelLimit !== undefined && rawWindow !== undefined
          ? Math.min(rawWindow, modelLimit)
          : (rawWindow ?? modelLimit)
      const limits = resolveSummaryLimits(settings, effectiveWindow)
      const render = {
        showTimeline: settings.showTimeline,
        showBlockTokens: settings.showBlockTokens,
      }
      const store = stateStore(ctx.storage)
      let summaryOverride: string | undefined
      const result = await store.transact<BlockUpdateResult>(request.sessionID, (current) => {
        if (isSessionDeleted(request.sessionID)) return { result: { ok: false, code: "noSession" } }
        if (isCompactionInFlight(request.sessionID)) return { result: { ok: false, code: "compacting" } }
        const outcome = editBlock({
          state: current,
          blockID: request.blockID,
          expectedAt: request.expectedAt,
          text: request.text,
          blockChars: limits.blockChars,
          totalChars: limits.budgetTokens,
          render,
          ...(request.mode === undefined ? {} : { mode: request.mode }),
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
        const effective = applyPendingCorrections(
          outcome.state.blocks,
          outcome.state.pendingCorrections,
        ).blocks
        summaryOverride = renderAll(effective, outcome.state.pending, render)
        return { next: outcome.state, result: { ok: true } }
      })
      if (result.ok) {
        await recomputeSessionStats(ctx, request.sessionID, { summaryOverride })
      }
      return result
    },
    cacheHistoryGet: async (input) => {
      const sessionID = (input as { readonly sessionID: string }).sessionID
      if (!(await checkSessionOwnership(ctx, sessionID)).owned) {
        return { samples: [], drops: [] }
      }
      const history = await loadCacheHistoryLight(ctx.storage, sessionID)
      // 旧格式在后台完整拆表；TUI 只读轻量键，绝不为打开面板同步解析 300MB 级对象。
      const migrating =
        history.samples.length === 0 && scheduleLegacyMigration(ctx.storage, sessionID)
      // 没有历史时后台补写一次，不阻塞本次 RPC；后续刷新即可看到。
      if (!isDisposed() && history.samples.length === 0 && !backfills.has(sessionID)) {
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
      if (!(await checkSessionOwnership(ctx, request.sessionID)).owned) return {}
      const bodies = await loadCacheDropBodies(ctx.storage, request.sessionID, request.messageID)
      return bodies ?? {}
    },
    compactionProgressGet: (input) => {
      const sessionID = (input as { readonly sessionID: string }).sessionID
      const progress = getCompactionProgress(sessionID)
      return Promise.resolve(progress === undefined ? {} : { progress })
    },
    migrationProgressGet: () => {
      const progress = getMigrationProgress()
      return Promise.resolve(progress === undefined ? {} : { progress })
    },
    groupProgressGet: () => Promise.resolve({ items: getGroupProgressList() }),
    nativeCompactionDisable: async (input) => {
      const rawPath = (input as { readonly path?: unknown }).path
      if (typeof rawPath !== "string" || rawPath.trim().length === 0 || !isAbsolute(rawPath)) {
        return { ok: false, error: "invalid config path" }
      }
      const target = resolve(rawPath)
      const name = basename(target).toLowerCase()
      const isAllowedName = name === "opencode.json" || name === "opencode.jsonc"
      const roots = [resolve(directory), resolve(homedir(), ".config", "opencode")]
      const inAllowedRoot = roots.some((root) => {
        const rel = relative(root, target)
        return rel.length > 0 && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel)
      })
      if (!isAllowedName || !inAllowedRoot) {
        return { ok: false, error: "disallowed config path" }
      }
      return disableNativeCompaction(target)
    },
  })

  const rpcEvents = (rpc as { events: { emit(name: string, data: unknown): Promise<void> } }).events
  const watcher = watchConfigFiles({
    files: configFiles,
    onChange: async () => {
      if (isDisposed()) return
      clearConfigCache()
      try {
        const settings = await loadSettings(ctx)
        if (isDisposed()) return
        const parsed = parseServerSettings(settings)
        if (parsed !== undefined && options?.onSaved !== undefined) {
          await options.onSaved(parsed)
        }
        if (isDisposed()) return
        const resolvedWindow = await readStoredWindow(ctx)
        if (isDisposed()) return
        void rpcEvents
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

  const offCompactionProgress = onCompactionProgress((progress) => {
    void rpcEvents.emit("compactionProgress", progress).catch(() => undefined)
  })
  const offMigrationProgress = onMigrationProgress((progress) => {
    void rpcEvents.emit("migrationProgress", progress).catch(() => undefined)
  })
  const offGroupProgress = onGroupProgress((item) => {
    void rpcEvents.emit("groupProgress", item).catch(() => undefined)
  })

  return {
    dispose: async () => {
      disposed = true
      offCompactionProgress()
      offMigrationProgress()
      offGroupProgress()
      watcher.dispose()
      await rpc.dispose()
    },
  }
}
