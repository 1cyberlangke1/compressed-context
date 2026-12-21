/**
 * 输入：可选初始键值映射。
 * 输出：测试共享的内存 storage 替身（含 `scan`）与确定性 `createDeferred` 门闩。
 * 预期：统一单测内存状态与并发同步原语，避免各测试文件重复实现样板。
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Schema } from "effect"

import type { StorageLike } from "../src/compression/state.ts"

export type ScanStorage = StorageLike & {
  readonly scan: (options: { prefix: string; limit: number; after?: string }) => Promise<{
    entries: readonly { key: string; value: unknown }[]
    next?: string
  }>
}

export type MemoryStorage = ScanStorage & {
  readonly values: Map<string, unknown>
  readonly data: Map<string, unknown>
}

/** 创建支持 `get` / `set` / `remove` / `scan` 的内存 storage 替身。 */
export function createMemoryStorage(initial: Record<string, unknown> = {}): MemoryStorage {
  const values = new Map<string, unknown>(Object.entries(initial))
  return {
    values,
    data: values,
    get: (key) => Promise.resolve(values.get(key) as Schema.Json | undefined),
    set: (key, value) => {
      values.set(key, value)
      return Promise.resolve()
    },
    remove: (key) => {
      values.delete(key)
      return Promise.resolve()
    },
    scan: ({ prefix, limit, after }) => {
      const keys = [...values.keys()]
        .filter((key) => key.startsWith(prefix) && (after === undefined || key > after))
        .sort()
      const page = keys.slice(0, limit)
      return Promise.resolve({
        entries: page.map((key) => ({ key, value: values.get(key) })),
        ...(page.length === limit && page.length > 0 ? { next: page[page.length - 1] } : {}),
      })
    },
  }
}

/** 创建可手动 resolve 的确定性 Promise 门闩，替代并发单测中的魔法 sleep。 */
export function createDeferred<T = void>(): {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
} {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

/** 跟踪并在 cleanup() 时统一删除临时目录，替代各测试文件重复的 tempDirs 样板。 */
export function createTempDirTracker(): {
  readonly track: (dir: string) => string
  readonly make: (prefix: string) => string
  readonly cleanup: () => void
} {
  const dirs: string[] = []
  return {
    track: (dir) => {
      dirs.push(dir)
      return dir
    },
    make: (prefix) => {
      const dir = mkdtempSync(join(tmpdir(), prefix))
      dirs.push(dir)
      return dir
    },
    cleanup: () => {
      while (dirs.length > 0) {
        const dir = dirs.pop()
        if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
      }
    },
  }
}
