import { statSync, type FSWatcher } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test, vi } from "vitest"

import {
  collectChangedFiles,
  fingerprintChanged,
  guardWatcherError,
  statFingerprint,
  watchConfigFiles,
} from "../src/compression/settings-watcher.ts"

const cleanup: string[] = []

/** 输入：无；输出：临时工作区目录与其中的配置文件路径。预期：隔离在系统临时目录。 */
async function workspace(): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), "cc-watcher-"))
  cleanup.push(dir)
  const file = join(dir, "compressed-context.json")
  await writeFile(file, "{}", "utf8")
  return { dir, file }
}

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("watchConfigFiles 配置监听器", () => {
  test("外部直接写入目标文件时触发回调", async () => {
    const { file } = await workspace()
    let calls = 0

    const watcher = watchConfigFiles({
      files: [file],
      debounceMs: 50,
      onChange: () => {
        calls += 1
      },
    })

    try {
      // macOS FSEvents 注册有短暂异步窗口，稍等再写并兜底补写一次，避免 CI 偶发漏事件。
      await new Promise((resolve) => setTimeout(resolve, 150))
      await writeFile(file, JSON.stringify({ triggerPercent: 88 }), "utf8")
      let nudged = false
      const startedAt = Date.now()
      await vi.waitFor(async () => {
        if (calls === 0 && !nudged && Date.now() - startedAt > 1000) {
          nudged = true
          await writeFile(file, JSON.stringify({ triggerPercent: 89 }), "utf8")
        }
        expect(calls).toBeGreaterThanOrEqual(1)
      }, { timeout: 4000, interval: 50 })
    } finally {
      watcher.dispose()
    }
  })

  test("本进程标记自己写入时忽略该事件", async () => {
    const { file } = await workspace()
    let calls = 0

    const watcher = watchConfigFiles({
      files: [file],
      debounceMs: 50,
      onChange: () => {
        calls += 1
      },
    })

    try {
      // 标记为本进程写入
      watcher.markSelfSaved(file)
      await writeFile(file, JSON.stringify({ triggerPercent: 85 }), "utf8")
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(calls).toBe(0)
    } finally {
      watcher.dispose()
    }
  })

  test("dispose 后不再接收文件变更", async () => {
    const { file } = await workspace()
    let calls = 0

    const watcher = watchConfigFiles({
      files: [file],
      debounceMs: 50,
      onChange: () => {
        calls += 1
      },
    })

    watcher.dispose()
    await writeFile(file, JSON.stringify({ triggerPercent: 90 }), "utf8")
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(calls).toBe(0)
  })

  test("同目录无关文件写入不触发回调", async () => {
    const { dir, file } = await workspace()
    let calls = 0

    const watcher = watchConfigFiles({
      files: [file],
      debounceMs: 50,
      onChange: () => {
        calls += 1
      },
    })

    try {
      await writeFile(join(dir, "unrelated.txt"), "noise", "utf8")
      await writeFile(join(dir, "opencode.json"), "{}", "utf8")
      await new Promise((resolve) => setTimeout(resolve, 250))
      expect(calls).toBe(0)
    } finally {
      watcher.dispose()
    }
  })

  test("filename 为 null 的兜底路径靠指纹判定：未变不报、真变才报", async () => {
    const { file } = await workspace()
    const fingerprints = new Map<string, string>()
    fingerprints.set(file, statFingerprint(statSync(file)))

    // 文件没动：指纹相同，不应误报。
    expect(await collectChangedFiles([file], fingerprints)).toEqual([])
    expect(fingerprintChanged(fingerprints.get(file), fingerprints.get(file))).toBe(false)

    // 文件被写入（size 变化）：应报出该文件并刷新基线。
    await writeFile(file, JSON.stringify({ triggerPercent: 42 }), "utf8")
    expect(await collectChangedFiles([file], fingerprints)).toEqual([file])
    // 基线刷新后再次核对：已无变化，不再重复报。
    expect(await collectChangedFiles([file], fingerprints)).toEqual([])
  })

  test("watcher error 事件被安全吞掉，监听器不因错误崩溃", () => {
    const listeners = new Map<string, (error: Error) => void>()
    const fakeWatcher = {
      on(event: string, handler: (error: Error) => void) {
        listeners.set(event, handler)
        return this
      },
    } as unknown as FSWatcher

    guardWatcherError(fakeWatcher)
    const handler = listeners.get("error")
    expect(handler).toBeTypeOf("function")
    expect(() => handler?.(new Error("watcher exploded"))).not.toThrow()
  })
})
