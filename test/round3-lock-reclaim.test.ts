import { describe, expect, it, vi } from "vitest"

const {
  openSyncMock,
  readFileSyncMock,
  statSyncMock,
  unlinkSyncMock,
  writeFileSyncMock,
  closeSyncMock,
  mkdirSyncMock,
} = vi.hoisted(() => ({
  openSyncMock: vi.fn(),
  readFileSyncMock: vi.fn(),
  statSyncMock: vi.fn(),
  unlinkSyncMock: vi.fn(),
  writeFileSyncMock: vi.fn(),
  closeSyncMock: vi.fn(),
  mkdirSyncMock: vi.fn(),
}))

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>()
  return {
    ...actual,
    mkdirSync: mkdirSyncMock,
    openSync: openSyncMock,
    readFileSync: readFileSyncMock,
    statSync: statSyncMock,
    unlinkSync: unlinkSyncMock,
    writeFileSync: writeFileSyncMock,
    closeSync: closeSyncMock,
  }
})

import { acquireDownloadLock } from "../src/compression/semantic-model-download.ts"

describe("Round-3 TDD regression #5", () => {
  it("acquireDownloadLock retries tryAcquireReclaim when reclaimPath becomes missing", () => {
    let lockCreateAttempts = 0
    let reclaimCreateAttempts = 0

    openSyncMock.mockImplementation((path: string) => {
      if (path.endsWith(".reclaim")) {
        reclaimCreateAttempts += 1
        // First reclaim attempt fails (racing holder exists), second succeeds (holder just released it)
        if (reclaimCreateAttempts === 1) {
          const err = new Error("EEXIST") as NodeJS.ErrnoException
          err.code = "EEXIST"
          throw err
        }
        return 42
      }
      lockCreateAttempts += 1
      // First lock attempt fails (stale lock exists), second succeeds after reclaim
      if (lockCreateAttempts === 1) {
        const err = new Error("EEXIST") as NodeJS.ErrnoException
        err.code = "EEXIST"
        throw err
      }
      return 41
    })

    readFileSyncMock.mockImplementation((path: string) => {
      if (path.endsWith(".reclaim")) {
        // Reclaim file disappeared before we could inspect it
        const err = new Error("ENOENT") as NodeJS.ErrnoException
        err.code = "ENOENT"
        throw err
      }
      // Existing lock file is stale (old timestamp)
      return JSON.stringify({ pid: 99999999, at: 0, token: "old" })
    })

    statSyncMock.mockImplementation(() => {
      const err = new Error("ENOENT") as NodeJS.ErrnoException
      err.code = "ENOENT"
      throw err
    })

    unlinkSyncMock.mockImplementation(() => undefined)
    writeFileSyncMock.mockImplementation(() => undefined)
    closeSyncMock.mockImplementation(() => undefined)
    mkdirSyncMock.mockImplementation(() => undefined)

    const release = acquireDownloadLock("/tmp/fake-model-dir")
    expect(reclaimCreateAttempts).toBe(2)
    expect(unlinkSyncMock).not.toHaveBeenCalledWith(expect.stringMatching(/\.reclaim$/))
    expect(typeof release).toBe("function")
  })
})
