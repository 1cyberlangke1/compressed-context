import { Plugin } from "@opencode/plugin"

import {
  forgetPromptTokens,
  maybeAutoCompress,
  maybeAutoCompressStep,
  maybeNudge,
} from "./compression/auto.ts"
import { recordCacheHistoryStep, recordCacheHistoryUsage, flushAllCacheHistorySamples } from "./compression/cache-history.ts"
import { dropTracker } from "./compression/cache-drops.ts"
import {
  applyScaleTokens,
  flushAllScaleFeedback,
  loadEffectiveScale,
  recordScaleFeedback,
} from "./compression/estimate-scale.ts"
import { adoptNativeCheckpoint } from "./compression/adopt.ts"
import { injectPendingCorrections } from "./compression/block-correction.ts"
import { handleCompaction } from "./compression/compaction.ts"
import { cleanupStaleTempFiles } from "./compression/decompress.ts"
import { reconcileAll, startSessionEvents } from "./compression/events.ts"
import { loadServerSettings, type ServerSettings } from "./compression/settings.ts"
import { forgetSessionRole, hideTools, isSubagentSession } from "./compression/session-role.ts"
import { updateSessionMetadata } from "./compression/session-metadata.ts"
import { peekSessionSnapshot, rememberSessionSnapshot } from "./compression/session-ownership.ts"
import { registerSettingsRpc, type Disposable } from "./compression/settings-rpc.ts"
import { registerCompressTool } from "./compression/tool.ts"
import { registerSearchContextTool } from "./compression/search-context-tool.ts"
import { getSemanticRuntime } from "./compression/semantic-engine.ts"
import { resolveConfiguredDownloadOptions } from "./compression/semantic-model-download.ts"
import { closeSharedTranscriptDb, defaultSearchDbPath, getSharedTranscriptDb } from "./compression/transcript-db.ts"
import { scheduleLegacyTranscriptMigration } from "./compression/transcript-migration.ts"
import { createKernel, defineFeature, type Feature } from "./core/kernel.ts"
import { setBounded } from "./shared/bounded.ts"
import { effectiveDecompressTempMaxAgeHours } from "./shared/settings.ts"
import { usageFromWireBody } from "./shared/wire-usage.ts"
import {
  createStats,
  mergeMetadata,
  parseStats,
  scaleTokenCategories,
  shouldPublish,
  withLastRequest,
  STATS_KEY,
  type ContextStats,
} from "./shared/stats.ts"
import {
  addAppendedText,
  estimateContext,
  totalCategories,
  type TokenCategories,
} from "./shared/tokens.ts"

/** 进程内每实例缓存的最大会话条目数，防止长期运行内存无限增长。 */
const MAX_MEMORY_SESSIONS = 128

export default Plugin.define({
  id: "compressed-context",

  /**
   * 输入：OpenCode 注入的插件上下文 ctx。
   * 输出：注册 compress 工具、设置 RPC、context / compaction 钩子与事件订阅，并返回异步清理函数。
   * 预期：块链通过 compaction 落盘；http 钩子仅在开启缓存突变时动态挂载，关闭时零宿主机克隆开销。
   */
  async setup(ctx) {
    const published = new Map<string, ContextStats>()
    /** 最近一次请求的本地估算快照：等这一步的 usage 回来时做自适应反馈。 */
    const pendingSamples = new Map<
      string,
      {
        readonly model: { readonly providerID: string; readonly id: string }
        readonly baseTokens: number
        /** 发出前展示/判定用的缩放后估算总量（用于最新请求对比）。 */
        readonly estimatedTotal: number
        readonly at: number
      }
    >()
    const SAMPLE_MAX_AGE_MS = 10 * 60_000
    const disposables: Disposable[] = []
    let httpHooks: Disposable[] = []
    let httpHooksEnabled = false
    let httpSyncChain: Promise<void> = Promise.resolve()
    let disposed = false
    /** 输入：无；输出：当前实例是否已清理；预期：跨 await 读取可变生命周期状态，避免控制流把其为常量。 */
    const isDisposed = (): boolean => disposed

    // 清理上一个进程留下的解压临时文件；保留期由当前设置决定，默认 24 小时。
    const initialSettings = await loadServerSettings(ctx)
    await cleanupStaleTempFiles({
      maxAgeMs: effectiveDecompressTempMaxAgeHours(initialSettings) * 60 * 60 * 1000,
    })

    /** 输入：一组 Disposable；输出：无；预期：并发清理并吞掉单个 dispose 异常。 */
    const disposeAll = async (items: readonly Disposable[]): Promise<void> => {
      await Promise.all(items.map((item) => item.dispose().catch(() => undefined)))
    }

    /** 输入：sessionID；输出：无；预期：使进程内估算、待配对样本与 prompt token 缓存失效。 */
    const invalidateSessionEstimate = (sessionID: string): void => {
      published.delete(sessionID)
      pendingSamples.delete(sessionID)
      forgetPromptTokens(ctx, sessionID)
    }

    /** 输入：sessionID；输出：无；预期：会话空闲时丢掉没等到 usage 的 pending，保留上一份报文。 */
    const clearSessionMemory = (sessionID: string): void => {
      published.delete(sessionID)
      pendingSamples.delete(sessionID)
      dropTracker().clearPending(sessionID)
    }

    const LAST_REQUEST_FLUSH_DELAY_MS = 3_000
    interface PendingLastRequest {
      readonly estimatedTotal: number
      readonly realTotal: number
      readonly at: number
      timer: ReturnType<typeof setTimeout> | undefined
    }
    const pendingLastRequests = new Map<string, PendingLastRequest>()

    const flushLastRequest = async (sessionID: string): Promise<void> => {
      const entry = pendingLastRequests.get(sessionID)
      if (entry === undefined) return
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer)
        entry.timer = undefined
      }
      pendingLastRequests.delete(sessionID)
      await updateSessionMetadata(ctx, sessionID, (metadata) => {
        const current = parseStats(metadata?.[STATS_KEY])
        return mergeMetadata(
          metadata,
          withLastRequest(current, entry.estimatedTotal, entry.realTotal, entry.at),
        )
      })
    }

    const flushAllLastRequests = async (): Promise<void> => {
      const sessionIDs = [...pendingLastRequests.keys()]
      await Promise.all(sessionIDs.map((sessionID) => flushLastRequest(sessionID).catch(() => undefined)))
    }

    const discardLastRequest = (sessionID: string): void => {
      const entry = pendingLastRequests.get(sessionID)
      if (entry?.timer !== undefined) clearTimeout(entry.timer)
      pendingLastRequests.delete(sessionID)
    }

    const scheduleLastRequest = (
      sessionID: string,
      estimatedTotal: number,
      realTotal: number,
      at: number,
    ): void => {
      const existing = pendingLastRequests.get(sessionID)
      if (existing?.timer !== undefined) clearTimeout(existing.timer)
      // 立即写穿内存会话快照，供只读路径零延迟看到最新估算/真实对比。
      const cached = peekSessionSnapshot(ctx, sessionID)
      if (cached !== undefined) {
        const current = parseStats(cached.metadata?.[STATS_KEY])
        const metadata = mergeMetadata(cached.metadata, withLastRequest(current, estimatedTotal, realTotal, at))
        rememberSessionSnapshot(ctx, sessionID, { ...cached, metadata })
      }
      const entry: PendingLastRequest = { estimatedTotal, realTotal, at, timer: undefined }
      entry.timer = setTimeout(() => {
        entry.timer = undefined
        if (pendingLastRequests.get(sessionID) === entry) {
          void flushLastRequest(sessionID).catch(() => undefined)
        }
      }, LAST_REQUEST_FLUSH_DELAY_MS)
      entry.timer.unref()
      pendingLastRequests.set(sessionID, entry)
    }

    /** 输入：sessionID；输出：无；预期：会话删除时清掉进程内状态与角色缓存。 */
    const forgetMemory = (sessionID: string): void => {
      discardLastRequest(sessionID)
      invalidateSessionEstimate(sessionID)
      forgetSessionRole(ctx, sessionID)
      dropTracker().forget(sessionID)
    }

    const publishStats = async (sessionID: string, stats: ContextStats): Promise<void> => {
      // metadata 是整体替换语义；统计和终止原因可能同时写，必须串行合并。
      await updateSessionMetadata(ctx, sessionID, (metadata) => mergeMetadata(metadata, stats))
    }

    /**
     * 输入：是否启用缓存突变抓包。
     * 输出：无。
     * 预期：串行切换 http.request / http.response 钩子；关闭时彻底注销，
     *       避免宿主在每次 LLM 请求上额外克隆完整请求体和包装流式响应。
     */
    const syncHttpHooks = (enabled: boolean): Promise<void> => {
      const task = httpSyncChain.then(async () => {
        if (disposed || enabled === httpHooksEnabled) return
        if (!enabled) {
          const previous = httpHooks
          httpHooks = []
          httpHooksEnabled = false
          await disposeAll(previous)
          return
        }
        const registered: Disposable[] = []
        try {
          registered.push(
            await ctx.session.hook("http.request", async (event) => {
              if (disposed) return
              const settings = await loadServerSettings(ctx)
              if (!settings.cacheDropsEnabled) {
                dropTracker().forget(event.sessionID)
                return
              }
              // 子代理会话短命，侧栏不展示；不抓它的报文，省内存也避免噪声。
              if (await isSubagentSession(ctx, event.sessionID)) return
              try {
                const body = await event.request.clone().text()
                const modelRef = event.model as { readonly providerID?: string; readonly id?: string } | undefined
                const model =
                  modelRef?.providerID !== undefined && modelRef.id !== undefined
                    ? `${modelRef.providerID}/${modelRef.id}`
                    : undefined
                dropTracker().capture(event.sessionID, {
                  body,
                  at: Date.now(),
                  kind: event.kind,
                  ...(model === undefined ? {} : { model }),
                })
              } catch {
                // 请求体读失败只影响这条记录，不影响真正发出去的请求。
              }
            }),
          )
          registered.push(
            await ctx.session.hook("http.response", async (event) => {
              if (disposed || event.kind === "primary") return
              const settings = await loadServerSettings(ctx)
              if (!settings.cacheDropsEnabled) return
              if (await isSubagentSession(ctx, event.sessionID)) return
              const sessionID = event.sessionID
              const kind = event.kind
              const model = `${event.model.providerID}/${event.model.id}`
              const sampleID = `${kind}:${Date.now().toString(36)}`
              void event.response
                .clone()
                .text()
                .then((text) => {
                  if (disposed) return undefined
                  const tokens = usageFromWireBody(text)
                  if (tokens === undefined) return undefined
                  return recordCacheHistoryUsage(ctx, sessionID, { sampleID, kind, tokens, model })
                })
                .catch(() => undefined)
            }),
          )
        } catch (error) {
          await disposeAll(registered)
          throw error
        }
        if (isDisposed()) {
          await disposeAll(registered)
          return
        }
        httpHooks = registered
        httpHooksEnabled = true
      })
      httpSyncChain = task.catch(() => undefined)
      return task
    }

    const compressTool = await registerCompressTool(ctx)
    disposables.push(compressTool)
    disposables.push(await registerSearchContextTool(ctx))
    const migrationAbort = new AbortController()
    const migrationPromise = scheduleLegacyTranscriptMigration(ctx.storage, () => getSharedTranscriptDb(), {
      signal: migrationAbort.signal,
      lockPath: `${defaultSearchDbPath()}.migrate.lock`,
    })
    let lastSemanticEnabled = initialSettings.searchSemanticEnabled
    let lastSemanticEndpointMode = initialSettings.searchSemanticEndpointMode
    let lastSemanticEndpointUrl = initialSettings.searchSemanticEndpointUrl
    // 功能特征只声明一次：工具可见性与设置变化响应都从内核派生，不再手写同步列表。
    const features: readonly Feature<ServerSettings>[] = [
      defineFeature<ServerSettings>({
        name: "compress",
        tool: "compress",
        settingKey: "enableCompressTool",
        onSettingsChange: async (settings) => {
          await compressTool.setFormat(settings.summaryFormat)
        },
      }),
      defineFeature<ServerSettings>({
        name: "search-context",
        tool: "search_context",
        settingKey: "enableSearchContextTool",
      }),
      defineFeature<ServerSettings>({
        name: "cache-drops-capture",
        onSettingsChange: async (settings) => {
          await syncHttpHooks(settings.cacheDropsEnabled)
        },
      }),
      defineFeature<ServerSettings>({
        name: "semantic-search",
        onSettingsChange: (settings) => {
          const enabledChanged = settings.searchSemanticEnabled !== lastSemanticEnabled
          const endpointChanged =
            settings.searchSemanticEndpointMode !== lastSemanticEndpointMode ||
            settings.searchSemanticEndpointUrl !== lastSemanticEndpointUrl
          lastSemanticEnabled = settings.searchSemanticEnabled
          lastSemanticEndpointMode = settings.searchSemanticEndpointMode
          lastSemanticEndpointUrl = settings.searchSemanticEndpointUrl
          if (!enabledChanged && !endpointChanged) return
          const dlOptions = resolveConfiguredDownloadOptions(
            settings.searchSemanticEndpointMode,
            settings.searchSemanticEndpointUrl,
          )
          const runtime = getSemanticRuntime()
          if (!settings.searchSemanticEnabled) {
            void runtime.syncEnabled(false, () => getSharedTranscriptDb())
            return
          }
          if (!enabledChanged && endpointChanged && runtime.getReadyModel() !== undefined) return
          if (!enabledChanged && endpointChanged) runtime.unload()
          void runtime.syncEnabled(true, () => getSharedTranscriptDb(), dlOptions)
        },
      }),
    ]
    const kernel = createKernel(features)
    // 摘要格式与缓存突变开关变化后立刻同步工具描述和 http 钩子挂载状态（统一走内核分发）。
    disposables.push(
      await registerSettingsRpc(ctx, {
        onSaved: async (settings) => {
          await kernel.notifySettings(settings)
        },
      }),
    )
    const stopEvents = startSessionEvents(ctx, {
      onSessionIdle: async (sessionID) => {
        await flushLastRequest(sessionID)
        clearSessionMemory(sessionID)
      },
      onSessionDeleted: forgetMemory,
      onSessionMoved: async (sessionID) => {
        await flushLastRequest(sessionID)
      },
      onCompactionEnded: async (sessionID) => {
        // 压缩完成后立即落盘待写 metadata 并失效进程内估算与已发布统计缓存，避免压缩前快照错配压缩后的 step.ended。
        await flushLastRequest(sessionID)
        invalidateSessionEstimate(sessionID)
      },
      onStepEnded: ({ sessionID, messageID, tokens }) => {
        // 输入：本 step 的 usage 事件；输出：无（后台异步落账）。
        // 预期：同步取走并删除本请求的 pending 快照，再脱离事件队列异步处理，避免下一请求 context
        //       覆盖槽位后错配，也避免等待事件队列里的 compaction.ended 造成时序回退。
        const pending = pendingSamples.get(sessionID)
        if (pending !== undefined) pendingSamples.delete(sessionID)
        const now = Date.now()
        const realTotal = tokens.input + tokens.cache.read + tokens.cache.write
        const validPending = pending !== undefined && now - pending.at <= SAMPLE_MAX_AGE_MS && realTotal > 0
        if (validPending) {
          // 最近一条真实请求的估算/真实对比：同步入队并写穿内存快照，确保后续 turn-end flush 不会竞态漏写。
          scheduleLastRequest(sessionID, pending.estimatedTotal, realTotal, now)
        }
        void (async () => {
          await recordCacheHistoryStep(ctx, sessionID, { messageID, tokens })
          if (validPending) {
            await recordScaleFeedback(ctx.storage, pending.model, {
              baseTokens: pending.baseTokens,
              realTokens: realTotal,
            })
          }
          await maybeAutoCompressStep({ ctx, sessionID, tokens })
        })().catch(() => undefined)
      },
    })
    // 工具注册后刷新一次工具表，让已存在的会话在下一次请求也能看到 compress。
    await ctx.tool.reload()
    void reconcileAll(ctx)

    /** 输入：角色、服务端设置与工具表；输出：无；预期：按内核派生的可见性删掉不应广告的工具键。 */
    const applyToolPolicyWith = (
      roleHidden: boolean,
      settings: ServerSettings,
      tools: Record<string, unknown>,
    ): void => {
      hideTools(tools, kernel.hiddenTools(settings, roleHidden))
    }

    // 三条请求路径都要覆盖：context（普通对话）、compaction（原生压缩）、generate（摘要请求）。
    const applyToolPolicy = async (input: {
      readonly sessionID: string
      readonly tools: Record<string, unknown>
    }): Promise<void> => {
      const [roleHidden, settings] = await Promise.all([
        isSubagentSession(ctx, input.sessionID),
        loadServerSettings(ctx),
      ])
      applyToolPolicyWith(roleHidden, settings, input.tools)
    }

    /** 输入：13 桶原始分类 + 倍率；输出：合计精确等于夹紧倍率后估算总量的缩放分类。 */
    const scaledCategories = (local: TokenCategories, factor: number): TokenCategories => {
      const localTotal = totalCategories(local)
      if (localTotal <= 0) return local
      return scaleTokenCategories(local, applyScaleTokens(localTotal, factor), { force: true })
    }

    disposables.push(
      await ctx.session.hook("context", async (event) => {
        const [isSubagent, settings, scale] = await Promise.all([
          isSubagentSession(ctx, event.sessionID),
          loadServerSettings(ctx),
          loadEffectiveScale(ctx.storage, event.model),
        ])
        const factor = scale.factor
        applyToolPolicyWith(isSubagent, settings, event.tools)

        await adoptNativeCheckpoint(ctx, event.sessionID, event.messages)

        // 单次上下文遍历同时算出 13 桶本地 categories 与 buckets，供 nudge / stats / auto 复用。
        let local = estimateContext({ system: event.system, tools: event.tools, messages: event.messages })
        const preCorrectionCategories = scaledCategories(local.categories, factor)
        // 尾部纠错只 append 在消息流末尾，不改写旧 checkpoint 前缀（保 KV-Cache）；增量计入估算。
        const correctionNotice = await injectPendingCorrections({
          ctx,
          sessionID: event.sessionID,
          messages: event.messages,
          isSubagent,
        })
        if (correctionNotice !== undefined) local = addAppendedText(local, correctionNotice)
        const notice = await maybeNudge({
          ctx,
          sessionID: event.sessionID,
          messages: event.messages,
          system: event.system,
          tools: event.tools,
          model: event.model,
          categories: preCorrectionCategories,
          settings,
          isSubagent,
        })
        // 提醒只追加一条纯文本：只扫描这段新增文本，避免整段上下文二次全量遍历。
        if (notice !== undefined) local = addAppendedText(local, notice)
        // 最终请求估算 = 13 桶固定估算 × 有界自适应倍率；原始 13 桶总量保留给反馈配对。
        const categories = scaledCategories(local.categories, factor)

        const now = Date.now()
        const stats = createStats(categories, now)
        // 记下这次请求的原始估算与展示估算：step.ended 的真实 usage 回来后更新倍率与对比。
        setBounded(
          pendingSamples,
          event.sessionID,
          {
            model: { providerID: event.model.providerID, id: event.model.id },
            baseTokens: totalCategories(local.categories),
            estimatedTotal: stats.estimatedTotal,
            at: now,
          },
          MAX_MEMORY_SESSIONS,
        )
        if (shouldPublish(published.get(event.sessionID), stats)) {
          setBounded(published, event.sessionID, stats, MAX_MEMORY_SESSIONS)
          void publishStats(event.sessionID, stats).catch(() => undefined)
        }

        await maybeAutoCompress({
          ctx,
          sessionID: event.sessionID,
          messages: event.messages,
          system: event.system,
          tools: event.tools,
          model: event.model,
          categories,
          settings,
        })
      }),
    )

    disposables.push(
      await ctx.session.hook("compaction", async (event) => {
        // 原生压缩请求走这里而非 context：同样的隐藏逻辑必须生效。
        await applyToolPolicy({ sessionID: event.sessionID, tools: event.tools })
        // 压缩会改写真实上下文，旧的 step prompt 统计、估算样本与已发布缓存不再代表下一次请求；模型倍率不清理。
        invalidateSessionEstimate(event.sessionID)
        return handleCompaction(ctx, event)
      }),
    )

    disposables.push(
      await ctx.session.hook("generate", async (event) => {
        // 插件自己的摘要请求走 generate 流：不隐藏的话，子代理的摘要请求
        // 仍然会向模型广告 compress/search_context。
        await applyToolPolicy({ sessionID: event.sessionID, tools: event.tools })
      }),
    )

    // 仅在开启缓存突变记录时挂载 http 钩子，关闭时避免宿主克隆完整请求体。
    await syncHttpHooks(initialSettings.cacheDropsEnabled)
    // 将旧库分词回填串行排在历史迁移之后，避免两者同时争抢 SQLite 写锁。
    const migrationAndBackfillPromise = migrationPromise
      .catch(() => undefined)
      .then(async () => {
        if (migrationAbort.signal.aborted) return
        const db = await getSharedTranscriptDb()
        await db.backfillSearchTokens(migrationAbort.signal)
      })
      .catch(() => undefined)
    if (initialSettings.searchSemanticEnabled) {
      void getSemanticRuntime().syncEnabled(
        true,
        () => getSharedTranscriptDb(),
        resolveConfiguredDownloadOptions(
          initialSettings.searchSemanticEndpointMode,
          initialSettings.searchSemanticEndpointUrl,
        ),
      )
    }

    return async () => {
      disposed = true
      stopEvents()
      // 卸载前把内存里合并的缓存历史样本、倍率与最近请求 metadata 落盘，否则最后一次 turn 的观测会丢。
      await Promise.all([
        flushAllCacheHistorySamples(ctx.storage),
        flushAllScaleFeedback(ctx.storage),
        flushAllLastRequests(),
      ])
      published.clear()
      pendingSamples.clear()
      await httpSyncChain.catch(() => undefined)
      const all = [...httpHooks, ...disposables]
      httpHooks = []
      httpHooksEnabled = false
      // 先卸载工具/RPC/钩子防止新写入，再中止并等待全部后台任务退出，最后关闭 SQLite。
      await disposeAll(all)
      migrationAbort.abort()
      await getSemanticRuntime().disposeAndWait()
      await migrationAndBackfillPromise
      await closeSharedTranscriptDb()
    }
  },
})
