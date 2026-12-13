import { Plugin } from "@opencode/plugin"

import {
  forgetPromptTokens,
  maybeAutoCompress,
  maybeAutoCompressStep,
  maybeNudge,
} from "./compression/auto.ts"
import { recordCacheHistoryStep, recordCacheHistoryUsage, flushAllCacheHistorySamples } from "./compression/cache-history.ts"
import { dropTracker } from "./compression/cache-drops.ts"
import { adoptNativeCheckpoint } from "./compression/adopt.ts"
import { handleCompaction } from "./compression/compaction.ts"
import { cleanupStaleTempFiles } from "./compression/decompress.ts"
import { reconcileAll, startSessionEvents } from "./compression/events.ts"
import { loadServerSettings, type ServerSettings } from "./compression/settings.ts"
import { forgetSessionRole, hideTools, isSubagentSession } from "./compression/session-role.ts"
import { updateSessionMetadata } from "./compression/session-metadata.ts"
import { registerSettingsRpc, type Disposable } from "./compression/settings-rpc.ts"
import { registerCompressTool } from "./compression/tool.ts"
import { registerDecompressTool } from "./compression/decompress-tool.ts"
import { registerCheckpointTreeTool } from "./compression/checkpoint-tree-tool.ts"
import {
  anchorModelKey,
  clearPrefixAnchor,
  createPrefixAnchor,
  deltaFromAnchor,
  estimateAnchoredUpperBound,
  fingerprintOfBuckets,
  flushCalibration,
  loadEffectiveCalibration,
  loadPrefixAnchor,
  recordCalibration,
  rememberPrefixAnchor,
  type CalibrationSample,
} from "./compression/calibration.ts"
import { createKernel, defineFeature, type Feature } from "./core/kernel.ts"
import { setBounded } from "./shared/bounded.ts"
import { effectiveDecompressTempMaxAgeHours } from "./shared/settings.ts"
import { usageFromWireBody } from "./shared/wire-usage.ts"
import { createStats, mergeMetadata, shouldPublish, type ContextStats } from "./shared/stats.ts"
import { addAppendedText, estimateContext, totalCategories } from "./shared/tokens.ts"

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
    /** 最近一次 context 钩子算出的字符构成：等这一步的 usage 回来时作校准样本。 */
    const pendingSamples = new Map<
      string,
      {
        readonly model: { readonly providerID: string; readonly id: string }
        readonly sample: Omit<CalibrationSample, "realTokens">
        readonly at: number
        readonly messageCount: number
        readonly fingerprint: string
        /** 文本部分硬顶（总硬顶减媒体 token），供锚的增量硬顶计算。 */
        readonly hardCeilingText: number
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

    /** 输入：sessionID；输出：无；预期：会话空闲时丢掉没等到 usage 的 pending，保留上一份报文。 */
    const clearSessionMemory = (sessionID: string): void => {
      published.delete(sessionID)
      pendingSamples.delete(sessionID)
      clearPrefixAnchor(sessionID)
      dropTracker().clearPending(sessionID)
    }

    /** 输入：sessionID；输出：无；预期：会话删除时清掉进程内状态与角色缓存。 */
    const forgetMemory = (sessionID: string): void => {
      published.delete(sessionID)
      pendingSamples.delete(sessionID)
      clearPrefixAnchor(sessionID)
      forgetSessionRole(ctx, sessionID)
      forgetPromptTokens(ctx, sessionID)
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
          await Promise.all(previous.map((item) => item.dispose().catch(() => undefined)))
          return
        }
        const registered: Disposable[] = []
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
        if (isDisposed()) {
          await Promise.all(registered.map((item) => item.dispose().catch(() => undefined)))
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
    disposables.push(await registerDecompressTool(ctx))
    disposables.push(await registerCheckpointTreeTool(ctx))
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
        name: "decompress",
        tool: "decompress",
        settingKey: "enableDecompressTool",
      }),
      defineFeature<ServerSettings>({
        name: "checkpoint-tree",
        tool: "checkpoint_tree",
        settingKey: "enableCheckpointTreeTool",
      }),
      defineFeature<ServerSettings>({
        name: "cache-drops-capture",
        onSettingsChange: async (settings) => {
          await syncHttpHooks(settings.cacheDropsEnabled)
        },
      }),
      // 计费守护是纯 TUI 展示功能（双槽渲染在 TUI 侧），服务端只在此声明归属键，
      // 让设置变更分发与工具可见性派生能统一索引到该功能；无工具、无事件订阅。
      defineFeature<ServerSettings>({
        name: "billing-guard",
        settingKey: "billingGuardEnabled",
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
      onSessionIdle: clearSessionMemory,
      onSessionDeleted: forgetMemory,
      onStepEnded: ({ sessionID, messageID, tokens }) =>
        void (async () => {
          await recordCacheHistoryStep(ctx, sessionID, { messageID, tokens })
          const pending = pendingSamples.get(sessionID)
          if (pending !== undefined) {
            pendingSamples.delete(sessionID)
            if (Date.now() - pending.at <= SAMPLE_MAX_AGE_MS) {
              const realTotal = tokens.input + tokens.cache.read + tokens.cache.write
              const modelKey = anchorModelKey(pending.model)
              const anchor = loadPrefixAnchor(sessionID, modelKey)
              // Layer 0：锚有效时只把增量喂给校准，未测量增量为零时跳过学习（record 内部会挡）。
              const delta =
                anchor === undefined
                  ? undefined
                  : deltaFromAnchor(anchor, {
                      buckets: pending.sample.buckets,
                      messageCount: pending.messageCount,
                      mediaTokens: pending.sample.mediaTokens,
                    })
              if (anchor !== undefined && delta === undefined) clearPrefixAnchor(sessionID, modelKey)
              const learnSample: CalibrationSample =
                delta === undefined || anchor === undefined
                  ? {
                      buckets: pending.sample.buckets,
                      mediaTokens: pending.sample.mediaTokens,
                      realTokens: realTotal,
                    }
                  : {
                      buckets: delta.buckets,
                      mediaTokens: delta.mediaTokens,
                      realTokens: realTotal - anchor.anchorTokens,
                    }
              await recordCalibration(ctx.storage, pending.model, learnSample)
              rememberPrefixAnchor(
                createPrefixAnchor({
                  sessionID,
                  modelKey,
                  fingerprint: pending.fingerprint,
                  messageCount: pending.messageCount,
                  buckets: pending.sample.buckets,
                  mediaTokens: pending.sample.mediaTokens,
                  anchorTokens: realTotal,
                  hardCeiling: pending.hardCeilingText,
                }),
              )
            }
          }
          await maybeAutoCompressStep({ ctx, sessionID, tokens })
        })(),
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

    disposables.push(
      await ctx.session.hook("context", async (event) => {
        const [isSubagent, settings, effective] = await Promise.all([
          isSubagentSession(ctx, event.sessionID),
          loadServerSettings(ctx),
          loadEffectiveCalibration(ctx.storage, event.model),
        ])
        const coefs = effective.coefs
        applyToolPolicyWith(isSubagent, settings, event.tools)

        await adoptNativeCheckpoint(ctx, event.sessionID, event.messages)

        // 单次上下文遍历同时算出 categories 与 buckets，供 nudge / stats / calibration / auto 复用。
        let measured = estimateContext(
          { system: event.system, tools: event.tools, messages: event.messages },
          coefs,
        )
        const notice = await maybeNudge({
          ctx,
          sessionID: event.sessionID,
          messages: event.messages,
          system: event.system,
          tools: event.tools,
          model: event.model,
          categories: measured.categories,
          settings,
          coefs,
          isSubagent,
        })
        // 提醒只追加一条纯文本：只扫描这段新增文本，避免整段上下文二次全量遍历。
        if (notice !== undefined) measured = addAppendedText(measured, notice, coefs)

        // Layer 0：锚有效时已发送前缀按真实值锁定，只对增量跑上界估算并回填 text 类别；
        // 前缀变短/被改写（桶回退）时清锚，下轮按全量估算并重新学习。
        const modelKey = anchorModelKey(event.model)
        const anchor = loadPrefixAnchor(event.sessionID, modelKey)
        if (anchor !== undefined) {
          const current = {
            buckets: measured.buckets,
            messageCount: event.messages.length,
            mediaTokens: measured.categories.media,
            hardCeiling: measured.hardCeiling - measured.categories.media,
          }
          if (deltaFromAnchor(anchor, current) === undefined) {
            clearPrefixAnchor(event.sessionID, modelKey)
          } else {
            const anchored = estimateAnchoredUpperBound(effective.state, anchor, current)
            const diff = anchored - totalCategories(measured.categories)
            if (diff !== 0) {
              measured = {
                ...measured,
                categories: {
                  ...measured.categories,
                  text: Math.max(0, measured.categories.text + diff),
                },
              }
            }
          }
        }

        const now = Date.now()
        const stats = createStats(measured.categories, now)
        // 记下这次请求的字符构成：usage 回来后按同一份统计校准系数。
        setBounded(
          pendingSamples,
          event.sessionID,
          {
            model: { providerID: event.model.providerID, id: event.model.id },
            sample: {
              buckets: measured.buckets,
              mediaTokens: stats.media,
            },
            at: now,
            messageCount: event.messages.length,
            fingerprint: fingerprintOfBuckets(measured.buckets, event.messages.length),
            hardCeilingText: measured.hardCeiling - stats.media,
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
          categories: measured.categories,
          settings,
          coefs,
        })
      }),
    )

    disposables.push(
      await ctx.session.hook("compaction", async (event) => {
        // 原生压缩请求走这里而非 context：同样的隐藏逻辑必须生效。
        await applyToolPolicy({ sessionID: event.sessionID, tools: event.tools })
        // 压缩会改写真实上下文，旧的 step prompt 统计不再代表下一次请求。
        forgetPromptTokens(ctx, event.sessionID)
        return handleCompaction(ctx, event)
      }),
    )

    disposables.push(
      await ctx.session.hook("generate", async (event) => {
        // 插件自己的摘要请求走 generate 流：不隐藏的话，子代理的摘要请求
        // 仍然会向模型广告 compress/decompress/checkpoint_tree。
        await applyToolPolicy({ sessionID: event.sessionID, tools: event.tools })
      }),
    )

    // 仅在开启缓存突变记录时挂载 http 钩子，关闭时避免宿主克隆完整请求体。
    await syncHttpHooks(initialSettings.cacheDropsEnabled)

    return async () => {
      disposed = true
      stopEvents()
      // 卸载前把内存里合并的样本与校准落盘，否则最后一次 turn 的观测会丢。
      await Promise.all([
        flushAllCacheHistorySamples(ctx.storage),
        flushCalibration(ctx.storage),
      ])
      published.clear()
      pendingSamples.clear()
      await httpSyncChain.catch(() => undefined)
      const all = [...httpHooks, ...disposables]
      httpHooks = []
      httpHooksEnabled = false
      await Promise.all(all.map((disposable) => disposable.dispose().catch(() => undefined)))
    }
  },
})
