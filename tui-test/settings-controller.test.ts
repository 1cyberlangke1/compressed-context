import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"

import type { ContextRpcClient, ContextSettingsResult } from "../src/shared/rpc.ts"
import { DEFAULT_SETTINGS, normalizeSettings, type Settings } from "../src/shared/settings.ts"
import { createSettingsController } from "../src/tui/settings-controller.ts"

interface ToastCall {
  readonly message: string
  readonly variant?: string | undefined
}

interface FakeRpcClient extends ContextRpcClient {
  readonly emitUpdated: (data: ContextSettingsResult) => void
}

/** 输入：toast 收集数组；输出：设置控制器需要的最小 TUI 上下文。 */
function fakeContext(toasts: ToastCall[]): Context {
  return {
    ui: {
      toast: {
        show: (call: ToastCall) => {
          toasts.push(call)
        },
      },
    },
  } as unknown as Context
}

/**
 * 输入：settingsGet 替身、settingsSet 调用收集数组、可选写入结果。
 * 输出：带 emitUpdated 的假 RPC 客户端。
 * 预期：测试可以手动触发 settingsUpdated 事件，并检查 settingsSet 是否被调用。
 */
function fakeRpc(
  get: () => Promise<ContextSettingsResult>,
  setCalls: Settings[],
  setResult: { readonly ok: boolean; readonly error?: string } = { ok: true },
): FakeRpcClient {
  let onUpdated: ((event: { readonly data: ContextSettingsResult }) => void) | undefined
  const client = {
    settingsGet: () => get(),
    settingsSet: (input: Settings) => {
      setCalls.push(input)
      return Promise.resolve(setResult)
    },
    events: {
      on: (_name: "settingsUpdated", handler: (event: { readonly data: ContextSettingsResult }) => void) => {
        onUpdated = handler
        return () => {
          if (onUpdated === handler) onUpdated = undefined
        }
      },
    },
  } as unknown as ContextRpcClient
  return {
    ...client,
    emitUpdated: (data: ContextSettingsResult) => {
      onUpdated?.({ data })
    },
  } as FakeRpcClient
}

const LOADED: ContextSettingsResult = normalizeSettings({
  ...DEFAULT_SETTINGS,
  triggerPercent: 77,
  models: { "deepseek-v4.1-flash": { contextLimit: 768000, triggerPercent: 90 } },
})

describe("TUI 设置控制器", () => {
  test("启动读取瞬时失败会重试并采用服务端配置", async () => {
    const toasts: ToastCall[] = []
    const setCalls: Settings[] = []
    let attempts = 0
    const rpc = fakeRpc(() => {
      attempts += 1
      if (attempts === 1) return Promise.reject(new Error("settingsGet 400"))
      return Promise.resolve(LOADED)
    }, setCalls)
    const controller = await createSettingsController({
      context: fakeContext(toasts),
      rpc,
      layers: ["/tmp/compressed-context.json"],
      callOptions: () => undefined,
      retryDelaysMs: [0],
    })
    try {
      expect(attempts).toBe(2)
      expect(controller.ready()).toBe(true)
      expect(controller.settings.triggerPercent).toBe(77)
      expect(controller.settings.models["deepseek-v4.1-flash"]?.contextLimit).toBe(768000)
      expect(setCalls.length).toBe(0)
      expect(toasts.length).toBe(0)
    } finally {
      controller.dispose()
    }
  })

  test("读取一直失败时 updateSettings 拒绝写盘、保持默认值并提示错误", async () => {
    const toasts: ToastCall[] = []
    const setCalls: Settings[] = []
    let getCalls = 0
    const rpc = fakeRpc(() => {
      getCalls += 1
      return Promise.reject(new Error("settingsGet 400"))
    }, setCalls)
    const controller = await createSettingsController({
      context: fakeContext(toasts),
      rpc,
      layers: ["/tmp/compressed-context.json"],
      callOptions: () => undefined,
      retryDelaysMs: [0, 0],
    })
    try {
      expect(controller.ready()).toBe(false)
      expect(getCalls).toBe(3)
      await controller.updateSettings((draft) => {
        draft.triggerPercent = 66
        draft.cacheDropsEnabled = true
      })
      expect(setCalls.length).toBe(0)
      expect(controller.settings.triggerPercent).toBe(DEFAULT_SETTINGS.triggerPercent)
      expect(controller.settings.cacheDropsEnabled).toBe(DEFAULT_SETTINGS.cacheDropsEnabled)
      expect(toasts.length).toBe(1)
      expect(toasts[0]?.variant).toBe("error")
      expect(toasts[0]?.message ?? "").toContain("settingsGet 400")
    } finally {
      controller.dispose()
    }
  })

  test("未就绪时保存前先重读成功并基于真实配置应用修改", async () => {
    const toasts: ToastCall[] = []
    const setCalls: Settings[] = []
    let getCalls = 0
    const rpc = fakeRpc(() => {
      getCalls += 1
      if (getCalls === 1) return Promise.reject(new Error("settingsGet 400"))
      return Promise.resolve(LOADED)
    }, setCalls)
    const controller = await createSettingsController({
      context: fakeContext(toasts),
      rpc,
      layers: ["/tmp/compressed-context.json"],
      callOptions: () => undefined,
      retryDelaysMs: [],
    })
    try {
      expect(controller.ready()).toBe(false)
      await controller.updateSettings((draft) => {
        draft.cacheDropsEnabled = true
      })
      expect(setCalls.length).toBe(1)
      expect(setCalls[0]?.triggerPercent).toBe(77)
      expect(setCalls[0]?.models["deepseek-v4.1-flash"]?.contextLimit).toBe(768000)
      expect(controller.settings.triggerPercent).toBe(77)
      expect(controller.settings.cacheDropsEnabled).toBe(true)
      expect(toasts.length).toBe(0)
    } finally {
      controller.dispose()
    }
  })

  test("settingsUpdated 事件到达后解除锁定并保留模型覆盖", async () => {
    const toasts: ToastCall[] = []
    const setCalls: Settings[] = []
    const rpc = fakeRpc(() => Promise.reject(new Error("settingsGet 400")), setCalls)
    const controller = await createSettingsController({
      context: fakeContext(toasts),
      rpc,
      layers: ["/tmp/compressed-context.json"],
      callOptions: () => undefined,
      retryDelaysMs: [],
    })
    try {
      expect(controller.ready()).toBe(false)
      rpc.emitUpdated(LOADED)
      expect(controller.ready()).toBe(true)
      expect(controller.settings.triggerPercent).toBe(77)
      await controller.updateSettings((draft) => {
        draft.cacheDropsEnabled = true
      })
      expect(setCalls.length).toBe(1)
      expect(setCalls[0]?.cacheDropsEnabled).toBe(true)
      expect(setCalls[0]?.models["deepseek-v4.1-flash"]?.contextLimit).toBe(768000)
      expect(toasts.length).toBe(0)
    } finally {
      controller.dispose()
    }
  })
})
