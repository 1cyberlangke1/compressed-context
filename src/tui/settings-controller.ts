/**
 * TUI 设置读取/写入控制器。
 *
 * 输入：TUI 上下文 + 已注册的 RPC 客户端 + 配置层路径 + 路由选项。
 * 输出：可读的 settings store、带就绪门控的 updateSettings、ready 查询与 dispose。
 * 预期：
 *   1. 启动读取 settingsGet 失败时按退避重试，避免服务端热重载瞬间的 400 直接打穿；
 *   2. 最终仍未读到设置时进入未就绪只读状态：界面可显示默认值，但任何保存都必须拒绝并提示，
 *      绝不能把默认值当成用户配置通过 settingsSet 写回磁盘；
 *   3. 未就绪时用户触发保存会先重新读取，读到真实配置后基于真实配置应用修改并保存；
 *   4. 收到服务端 settingsUpdated 事件或保存前重读成功后解除只读锁定。
 */

import type { Context } from "@opencode/plugin/tui/context"
import { createStore, reconcile } from "solid-js/store"

import { resolveMessages } from "../i18n/index.ts"
import { errorText } from "../shared/error-text.ts"
import type { ContextRpcClient, rpcLocation } from "../shared/rpc.ts"
import { DEFAULT_SETTINGS, localeArgument, normalizeSettings, type Settings } from "../shared/settings.ts"
import { applySettingsMutation, snapshotSettings } from "./settings-draft.ts"
import type { UpdateSettings } from "./types.ts"

/** 启动读取失败后的重试等待毫秒数；失败一次后依次等待再重试。 */
const SETTINGS_LOAD_RETRY_DELAYS_MS = [200, 500, 1000] as const

export interface SettingsControllerInput {
  readonly context: Context
  readonly rpc: ContextRpcClient
  readonly layers: readonly string[]
  /** 每次调用现算路由，避免把 setup 时尚未就绪的 location 固化。 */
  readonly callOptions: () => ReturnType<typeof rpcLocation>
  /** 覆盖默认重试等待（测试用）。 */
  readonly retryDelaysMs?: readonly number[] | undefined
}

export interface SettingsController {
  /** 当前设置 store（可能是默认值的只读展示态，直到 ready 为 true）。 */
  readonly settings: Settings
  /** 带就绪门控的写入函数；在未就绪且重读失败时不调用 settingsSet。 */
  readonly updateSettings: UpdateSettings
  /** 是否已成功从服务端读到（或事件同步到）真实设置。 */
  readonly ready: () => boolean
  /** 注销 settingsUpdated 监听。 */
  readonly dispose: () => void
}

/** 输入：毫秒；输出：等待后 resolve 的 Promise。 */
function wait(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * 输入：控制器依赖。
 * 输出：初始化完成的设置控制器（即使读取失败也会返回未就绪状态，不抛错阻断 TUI 启动）。
 * 预期：只有成功读取服务端配置或收到 settingsUpdated 后才允许写入；写入失败沿旧行为回滚并 toast。
 */
export async function createSettingsController(input: SettingsControllerInput): Promise<SettingsController> {
  const retryDelays = input.retryDelaysMs ?? SETTINGS_LOAD_RETRY_DELAYS_MS
  let lastLoadError: unknown

  /** 输入：无；输出：规范化后的真实设置，失败返回 undefined 并记录最后错误。 */
  const read = async (): Promise<Settings | undefined> => {
    try {
      const response = await input.rpc.settingsGet({ layers: input.layers }, input.callOptions())
      lastLoadError = undefined
      return normalizeSettings({ ...response })
    } catch (error) {
      lastLoadError = error
      return undefined
    }
  }

  /** 输入：失败后的重试等待列表；输出：首次读取或任一次重试成功后的设置。 */
  const readWithRetry = async (delays: readonly number[]): Promise<Settings | undefined> => {
    let loaded = await read()
    for (const delayMs of delays) {
      if (loaded !== undefined) return loaded
      await wait(delayMs)
      loaded = await read()
    }
    return loaded
  }

  const initial = await readWithRetry(retryDelays)
  let ready = initial !== undefined
  // 未就绪时用默认值仅供界面展示；updateSettings 的就绪门控保证这份默认值不会被保存回磁盘。
  const [settings, setSettings] = createStore<Settings>(initial ?? normalizeSettings({ ...DEFAULT_SETTINGS }))

  let disposed = false
  const isDisposed = (): boolean => disposed
  let writeChain: Promise<void> = Promise.resolve()
  let inFlightWrites = 0
  let pendingBroadcast: Settings | undefined

  const offSettingsUpdated = input.rpc.events.on("settingsUpdated", (event) => {
    if (isDisposed()) return
    const next = normalizeSettings({ ...event.data })
    if (inFlightWrites > 0) {
      pendingBroadcast = next
      return
    }
    setSettings(reconcile(next))
    ready = true
    lastLoadError = undefined
  })

  const runUpdate = async (mutation: Parameters<UpdateSettings>[0]): Promise<void> => {
    if (isDisposed()) return
    if (!ready) {
      const reloaded = await read()
      if (isDisposed()) return
      if (reloaded === undefined) {
        input.context.ui.toast.show({
          message: errorText(
            lastLoadError ?? new Error(resolveMessages(localeArgument(settings.locale)).settings.notLoaded),
          ),
          variant: "error",
        })
        return
      }
      setSettings(reconcile(reloaded))
      ready = true
    }
    // 必须连 models 一起浅拷贝：单独 spread store 时 models 仍是 store 的代理，
    // 往里写新键会被忽略，保存出去的 models 永远是空的。
    const previous: Settings = snapshotSettings(settings)
    const next = applySettingsMutation(settings, mutation)
    setSettings(reconcile(next))
    try {
      const result = await input.rpc.settingsSet({ ...next, layers: input.layers }, input.callOptions())
      if (!result.ok) {
        throw new Error(result.error ?? resolveMessages(localeArgument(settings.locale)).settings.writeFailed)
      }
      pendingBroadcast = undefined
    } catch (error) {
      if (isDisposed()) return
      setSettings(reconcile(previous))
      input.context.ui.toast.show({
        message: errorText(error),
        variant: "error",
      })
    }
  }

  const updateSettings: UpdateSettings = (mutation) => {
    inFlightWrites += 1
    const task = writeChain.then(() => runUpdate(mutation)).finally(() => {
      inFlightWrites -= 1
      if (inFlightWrites === 0 && pendingBroadcast !== undefined && !isDisposed()) {
        const buffered = pendingBroadcast
        pendingBroadcast = undefined
        setSettings(reconcile(buffered))
        ready = true
        lastLoadError = undefined
      }
    })
    writeChain = task.catch(() => undefined)
    return task
  }

  return {
    settings,
    updateSettings,
    ready: () => ready,
    dispose: () => {
      disposed = true
      offSettingsUpdated()
    },
  }
}
