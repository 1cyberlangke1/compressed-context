import { afterEach, describe, expect, it, vi } from "vitest"

import {
  acquireCompactionLock,
  endCompaction,
  endCompactionRequest,
  isCompactionInFlight,
  tryBeginCompactionRequest,
} from "../src/compression/inflight.ts"

afterEach(() => {
  vi.useRealTimers()
})

/** 输入：前缀；输出：不会与其它用例冲突的会话 id。 */
let seq = 0
function freshID(prefix: string): string {
  seq += 1
  return `${prefix}_${seq.toString()}`
}

describe("compaction 互斥", () => {
  it("acquireCompactionLock 抢占后，其它调用被拒绝，end 后释放", () => {
    const sessionID = freshID("begin")
    expect(acquireCompactionLock(sessionID)).toBeDefined()
    expect(acquireCompactionLock(sessionID)).toBeUndefined()
    expect(isCompactionInFlight(sessionID)).toBe(true)

    endCompaction(sessionID)
    expect(isCompactionInFlight(sessionID)).toBe(false)
    expect(acquireCompactionLock(sessionID)).toBeDefined()
    endCompaction(sessionID)
  })

  it("超过 TTL 的 running 条目被视为崩溃残留并自动失效", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"))
    const sessionID = freshID("ttl-running")
    expect(acquireCompactionLock(sessionID)).toBeDefined()

    vi.setSystemTime(new Date("2026-01-01T00:31:00Z"))
    expect(isCompactionInFlight(sessionID)).toBe(false)
    expect(acquireCompactionLock(sessionID)).toBeDefined()
    endCompaction(sessionID)
  })

  it("requested 锁在 TTL 内阻止重复发起，过期后放行", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"))
    const sessionID = freshID("requested")

    expect(tryBeginCompactionRequest(sessionID)).toBe(true)
    expect(tryBeginCompactionRequest(sessionID)).toBe(false)

    vi.setSystemTime(new Date("2026-01-01T00:11:00Z"))
    expect(tryBeginCompactionRequest(sessionID)).toBe(true)
    endCompactionRequest(sessionID)
  })

  it("正在压缩时拒绝发起请求", () => {
    const sessionID = freshID("inflight-request")
    expect(acquireCompactionLock(sessionID)).toBeDefined()
    expect(tryBeginCompactionRequest(sessionID)).toBe(false)
    endCompaction(sessionID)
  })

  it("条目数量超过上限时淘汰最老的记录", () => {
    const oldest = freshID("bound-oldest")
    expect(tryBeginCompactionRequest(oldest)).toBe(true)

    let latest = oldest
    for (let i = 0; i < 2_001; i += 1) {
      latest = freshID("bound")
      expect(tryBeginCompactionRequest(latest)).toBe(true)
    }

    // 最老的条目已被淘汰，可以重新抢到；最新条目仍在锁里。
    expect(tryBeginCompactionRequest(oldest)).toBe(true)
    expect(tryBeginCompactionRequest(latest)).toBe(false)

    endCompactionRequest(oldest)
    endCompactionRequest(latest)
  })
})
