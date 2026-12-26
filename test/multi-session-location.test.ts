import type { Plugin } from "@opencode/plugin"
import { describe, expect, test } from "vitest"

import { registerSettingsRpc } from "../src/compression/settings-rpc.ts"
import { sameLocation } from "../src/shared/location.ts"
import { rpcLocation } from "../src/shared/rpc.ts"
import { STATS_KEY } from "../src/shared/stats.ts"
import { createMemoryStorage } from "./helpers.ts"

describe("multi-session location & RPC routing", () => {
  test("sameLocation 归一化 Windows 斜杠、末尾斜杠与盘符大小写，同时严格区分 workspaceID", () => {
    expect(
      sameLocation(
        { directory: "C:/Users/35317/Desktop/YSM" },
        { directory: "C:\\Users\\35317\\Desktop\\YSM\\" },
      ),
    ).toBe(true)
    expect(
      sameLocation(
        { directory: "c:/Users/35317/Desktop/YSM", workspaceID: "ws-1" },
        { directory: "C:\\Users\\35317\\Desktop\\YSM", workspaceID: "ws-1" },
      ),
    ).toBe(true)
    expect(
      sameLocation(
        { directory: "C:/Users/35317/Desktop/YSM", workspaceID: "ws-1" },
        { directory: "C:\\Users\\35317\\Desktop\\YSM", workspaceID: "ws-2" },
      ),
    ).toBe(false)
    expect(
      sameLocation(
        { directory: "C:/Users/35317/Desktop/YSM" },
        { directory: "D:\\Git_Repository\\oldblock" },
      ),
    ).toBe(false)
  })

  test("rpcLocation 优先按目标 sessionID 的 location（含 workspaceID）路由，缺失时回退 context.location", () => {
    const context = {
      location: { directory: "D:\\Git_Repository\\oldblock", workspaceID: "ws-main" },
      data: {
        session: {
          get(sessionID: string) {
            if (sessionID === "ses_ysm") {
              return { location: { directory: "C:/Users/35317/Desktop/YSM", workspaceID: "ws-ysm" } }
            }
            return undefined
          },
        },
      },
    }

    expect(rpcLocation(context, "ses_ysm")).toEqual({
      location: { directory: "C:/Users/35317/Desktop/YSM", workspaceID: "ws-ysm" },
    })
    expect(rpcLocation(context, "ses_unknown")).toEqual({
      location: { directory: "D:\\Git_Repository\\oldblock", workspaceID: "ws-main" },
    })
    expect(rpcLocation(context)).toEqual({
      location: { directory: "D:\\Git_Repository\\oldblock", workspaceID: "ws-main" },
    })
  })

  test("Windows 正反斜杠差异下 statsGet 仍正确识别本实例会话并返回统计", async () => {
    const handlers: Record<string, (input: unknown) => Promise<unknown>> = {}
    const ctx = {
      storage: createMemoryStorage(),
      location: { directory: "C:\\Users\\35317\\Desktop\\YSM" },
      session: {
        get: () =>
          Promise.resolve({
            location: { directory: "C:/Users/35317/Desktop/YSM" },
            metadata: {
              [STATS_KEY]: {
                system: 100,
                tools: 200,
                tool: 300,
                text: 400,
                recent: 500,
                summaries: 0,
                media: 0,
                estimatedTotal: 1500,
                at: 1_700_000_000_000,
              },
            },
          }),
        context: () => Promise.resolve([]),
      },
      rpc: {
        register: (
          _definition: unknown,
          value: Record<string, (input: unknown) => Promise<unknown>>,
        ) => {
          Object.assign(handlers, value)
          return Promise.resolve({
            dispose: () => Promise.resolve(),
            events: { emit: () => Promise.resolve() },
          })
        },
      },
    } as unknown as Plugin.Context

    const disposable = await registerSettingsRpc(ctx)
    try {
      const statsRes = (await handlers["statsGet"]?.({ sessionID: "ses_win" })) as {
        readonly stats?: { readonly estimatedTotal: number }
      }
      expect(statsRes.stats?.estimatedTotal).toBe(1500)
    } finally {
      await disposable.dispose()
    }
  })
})
