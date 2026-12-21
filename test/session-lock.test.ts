import { describe, expect, it } from "vitest"

import { sessionChains, withSessionLock } from "../src/compression/session-lock.ts"
import { createDeferred } from "./helpers.ts"

describe("session-lock", () => {
  it("同一个会话按入队顺序串行", async () => {
    const tails = sessionChains(Symbol.for("compressed-context.test-lock-order"))
    const order: number[] = []
    const gate = createDeferred()

    const first = withSessionLock(tails, "ses_a", async () => {
      await gate.promise
      order.push(1)
    })
    const second = withSessionLock(tails, "ses_a", () => {
      order.push(2)
      return Promise.resolve()
    })

    await Promise.resolve()
    expect(order).toEqual([])
    gate.resolve()
    await Promise.all([first, second])

    expect(order).toEqual([1, 2])
    // 队列结束后清理自己入队的 tail。
    expect(tails.has("ses_a")).toBe(false)
  })

  it("不同会话互不阻塞", async () => {
    const tails = sessionChains(Symbol.for("compressed-context.test-lock-parallel"))
    const order: string[] = []
    const slowGate = createDeferred()

    const slow = withSessionLock(tails, "ses_slow", async () => {
      await slowGate.promise
      order.push("slow")
    })
    await withSessionLock(tails, "ses_fast", () => {
      order.push("fast")
      return Promise.resolve()
    })
    expect(order).toEqual(["fast"])
    slowGate.resolve()
    await slow

    expect(order).toEqual(["fast", "slow"])
  })

  it("任务异常向上抛，且不会卡住后续任务", async () => {
    const tails = sessionChains(Symbol.for("compressed-context.test-lock-error"))

    await expect(
      withSessionLock(tails, "ses_a", () => Promise.reject(new Error("boom"))),
    ).rejects.toThrow("boom")

    await expect(withSessionLock(tails, "ses_a", () => Promise.resolve(7))).resolves.toBe(7)
    expect(tails.has("ses_a")).toBe(false)
  })

  it("同一符号共用一张表，不同符号互不影响", () => {
    const first = sessionChains(Symbol.for("compressed-context.test-lock-shared"))
    const again = sessionChains(Symbol.for("compressed-context.test-lock-shared"))
    const other = sessionChains(Symbol.for("compressed-context.test-lock-other"))

    expect(first).toBe(again)
    expect(other).not.toBe(first)
  })
})
