import type { Plugin } from "@opencode/plugin"
import { afterEach, describe, expect, it, vi } from "vitest"

import {
  forgetSessionSnapshot,
  ownedSession,
  peekSessionSnapshot,
  readSessionSnapshot,
  rememberSessionSnapshot,
} from "../src/compression/session-ownership.ts"

interface FakeSession {
  readonly location: { readonly directory: string }
  readonly model?: { readonly providerID: string; readonly id: string }
}

/**
 * 输入：本实例目录 + 可选的宿主返回会话。
 * 输出：假上下文、get 调用计数、切换会话的函数。
 * 预期：session.get 可以被测试替换返回值或抛错，用来验证缓存命中时零 RPC。
 */
function harness(directory: string, initial: FakeSession | undefined = { location: { directory } }) {
  let gets = 0
  let current: FakeSession | undefined = initial
  const ctx = {
    location: { directory },
    session: {
      get: () => {
        gets += 1
        return Promise.resolve(current)
      },
    },
  } as unknown as Plugin.Context
  return {
    ctx,
    gets: () => gets,
    setSession: (session: FakeSession | undefined) => {
      current = session
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe("ownedSession", () => {
  it("同一实例重复判断只查询一次宿主", async () => {
    const { ctx, gets } = harness("/repo/a")

    expect(await ownedSession(ctx, "ses_a")).toBe(true)
    expect(await ownedSession(ctx, "ses_a")).toBe(true)

    expect(gets()).toBe(1)
  })

  it("location 不同的会话判为不属于，并且不会被反复查询", async () => {
    const { ctx, gets } = harness("/repo/a", { location: { directory: "/repo/b" } })

    expect(await ownedSession(ctx, "ses_a")).toBe(false)
    expect(await ownedSession(ctx, "ses_a")).toBe(false)

    expect(gets()).toBe(1)
  })

  it("查不到会话时 fail-closed", async () => {
    const { ctx, setSession } = harness("/repo/a")
    setSession(undefined)
    expect(await ownedSession(ctx, "ses_a")).toBe(false)
  })

  it("forgetSessionSnapshot 后重新查询宿主", async () => {
    const { ctx, gets, setSession } = harness("/repo/a")
    expect(await ownedSession(ctx, "ses_a")).toBe(true)

    setSession({ location: { directory: "/repo/b" } })
    forgetSessionSnapshot(ctx, "ses_a")

    expect(await ownedSession(ctx, "ses_a")).toBe(false)
    expect(gets()).toBe(2)
  })

  it("快照只对所属实例生效，另一个实例各自查询", async () => {
    const first = harness("/repo/a")
    const second = harness("/repo/a")

    expect(await ownedSession(first.ctx, "ses_a")).toBe(true)
    expect(await ownedSession(second.ctx, "ses_a")).toBe(true)

    expect(first.gets()).toBe(1)
    expect(second.gets()).toBe(1)
  })
})

describe("readSessionSnapshot", () => {
  it("TTL 内复用快照，过期后重新查询", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"))
    const { ctx, gets } = harness("/repo/a")

    expect(await readSessionSnapshot(ctx, "ses_a", 1_000)).toBeDefined()
    expect(await readSessionSnapshot(ctx, "ses_a", 1_000)).toBeDefined()
    expect(gets()).toBe(1)

    vi.setSystemTime(new Date("2026-01-01T00:00:02Z"))
    expect(await readSessionSnapshot(ctx, "ses_a", 1_000)).toBeDefined()
    expect(gets()).toBe(2)
  })

  it("maxAge=Infinity 时永远命中缓存", async () => {
    const { ctx, gets } = harness("/repo/a")
    await readSessionSnapshot(ctx, "ses_a", Number.POSITIVE_INFINITY)
    await readSessionSnapshot(ctx, "ses_a", Number.POSITIVE_INFINITY)
    expect(gets()).toBe(1)
  })

  it("查询失败返回 undefined，不留下过期快照", async () => {
    const { ctx } = harness("/repo/a")
    await readSessionSnapshot(ctx, "ses_a", Number.POSITIVE_INFINITY)

    const failing = {
      location: { directory: "/repo/a" },
      session: { get: () => Promise.reject(new Error("boom")) },
    } as unknown as Plugin.Context

    forgetSessionSnapshot(failing, "ses_a")
    expect(await readSessionSnapshot(failing, "ses_a", 0)).toBeUndefined()
    expect(peekSessionSnapshot(failing, "ses_a")).toBeUndefined()
  })
})

describe("rememberSessionSnapshot / peekSessionSnapshot", () => {
  it("写入后可直接读取，forget 后消失", () => {
    const { ctx } = harness("/repo/a")
    const session = { location: { directory: "/repo/a" } } as unknown as Parameters<
      typeof rememberSessionSnapshot
    >[2]
    rememberSessionSnapshot(ctx, "ses_a", session)

    expect(peekSessionSnapshot(ctx, "ses_a")).toBe(session)
    forgetSessionSnapshot(ctx, "ses_a")
    expect(peekSessionSnapshot(ctx, "ses_a")).toBeUndefined()
  })
})
