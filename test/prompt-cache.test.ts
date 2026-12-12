import type { Plugin } from "@opencode/plugin"
import { describe, expect, it } from "vitest"

import {
  forgetPromptTokens,
  measuredPromptTokens,
  rememberPromptTokens,
} from "../src/compression/auto.ts"

/** 输入：无；输出：记录 context 调用次数的假上下文。 */
function createCtx(): { readonly ctx: Plugin.Context; calls: () => number } {
  let contextCalls = 0
  const ctx = {
    session: {
      context: () => {
        contextCalls += 1
        return Promise.resolve([
          {
            type: "assistant",
            tokens: { input: 200, output: 10, reasoning: 0, cache: { read: 50, write: 0 } },
            content: [],
          },
        ])
      },
    },
  } as unknown as Plugin.Context
  return { ctx, calls: () => contextCalls }
}

describe("prompt token cache", () => {
  it("优先使用 step 缓存的真实 prompt，不读 session.context", async () => {
    const { ctx, calls } = createCtx()
    rememberPromptTokens(ctx, "ses_a", {
      input: 100,
      cache: { read: 50, write: 0 },
    })

    expect(await measuredPromptTokens(ctx, "ses_a")).toBe(150)
    expect(calls()).toBe(0)
  })

  it("forget 后回退到 session.context，并把读到的真实值重新缓存", async () => {
    const { ctx, calls } = createCtx()
    rememberPromptTokens(ctx, "ses_a", {
      input: 100,
      cache: { read: 50, write: 0 },
    })
    forgetPromptTokens(ctx, "ses_a")

    expect(await measuredPromptTokens(ctx, "ses_a")).toBe(250)
    expect(calls()).toBe(1)
    expect(await measuredPromptTokens(ctx, "ses_a")).toBe(250)
    expect(calls()).toBe(1)
  })
})
