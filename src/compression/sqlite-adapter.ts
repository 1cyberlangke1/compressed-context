/**
 * 跨平台零原生依赖 SQLite 适配层（Termux / Linux / macOS / Windows 通用）。
 *
 * 输入：数据库文件路径（或 `:memory:`）。
 * 输出：统一同步接口的轻量 `SqliteDatabase`。
 * 预期：
 *   - Bun / OpenCode / Android Termux 运行时优先使用内置 `bun:sqlite`；
 *   - Node 22+（Vitest 单测环境）自动回退到内置 `node:sqlite` (`DatabaseSync`)；
 *   - 零 C++ 原生编译依赖，避免 better-sqlite3 在 Termux / ARM64 / Windows 上的编译地狱；
 *   - 强制低内存上限配置：`cache_size = -4000`（~4MB）、`mmap_size = 0`、`temp_store = MEMORY`、
 *     `auto_vacuum = INCREMENTAL`、`busy_timeout = 5000`；`WAL` 失败时（如部分 Android 文件系统）
 *     自动降级为 `DELETE` 日志模式，绝不崩溃。
 */

import { chmodSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"

export interface SqliteStatement {
  run(...params: unknown[]): unknown
  get(...params: unknown[]): Record<string, unknown> | undefined
  all(...params: unknown[]): Record<string, unknown>[]
}

export interface SqliteDatabase {
  exec(sql: string): void
  prepare(sql: string): SqliteStatement
  close(): void
  /** 当前实际使用的底层驱动名，便于诊断与测试断言。 */
  readonly driver: "bun:sqlite" | "node:sqlite"
  /** 当前数据库是否支持 FTS5 trigram 分词器。 */
  readonly supportsFts5Trigram: boolean
}

interface RawBunStatement {
  run(...params: unknown[]): unknown
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

interface RawBunDatabase {
  exec(sql: string): void
  query(sql: string): RawBunStatement
  close(): void
}

interface RawNodeStatement {
  run(...params: unknown[]): unknown
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

interface RawNodeDatabase {
  exec(sql: string): void
  prepare(sql: string): RawNodeStatement
  close(): void
}

type SqliteDriver =
  | { readonly kind: "bun:sqlite"; readonly open: (path: string) => RawBunDatabase }
  | { readonly kind: "node:sqlite"; readonly open: (path: string) => RawNodeDatabase }

let cachedDriver: SqliteDriver | undefined

/** 输入：无；输出：当前运行时的内置 SQLite 驱动。 */
async function resolveDriver(): Promise<SqliteDriver> {
  if (cachedDriver !== undefined) return cachedDriver

  // Bun 运行时优先用 bun:sqlite（OpenCode 宿主与 Termux 均运行在 Bun 上）。
  const isBun = typeof (globalThis as { readonly Bun?: unknown }).Bun !== "undefined"
  if (isBun) {
    try {
      const bunSqliteModule = "bun:sqlite"
      const mod = (await import(bunSqliteModule)) as {
        readonly Database: new (path: string, options?: { create?: boolean }) => RawBunDatabase
      }
      cachedDriver = {
        kind: "bun:sqlite",
        open: (path) => new mod.Database(path, { create: true }),
      }
      return cachedDriver
    } catch {
      // 回退到 node:sqlite
    }
  }

  // Node 22.5+ 内置 node:sqlite，零外部依赖。
  const mod = (await import("node:sqlite")) as {
    readonly DatabaseSync: new (path: string) => RawNodeDatabase
  }
  cachedDriver = {
    kind: "node:sqlite",
    open: (path) => new mod.DatabaseSync(path),
  }
  return cachedDriver
}

/** 探测数据库实例是否可用 FTS5 + trigram 分词器（内存临时表探针，用完即删）。 */
function probeFts5Trigram(exec: (sql: string) => void): boolean {
  try {
    exec("CREATE VIRTUAL TABLE temp.__fts5_probe USING fts5(content, tokenize='trigram');")
    exec("DROP TABLE temp.__fts5_probe;")
    return true
  } catch {
    return false
  }
}

/** 应用低内存、高并发、Termux 安全的 SQLite PRAGMA 配置。 */
function applyPragmas(exec: (sql: string) => void, isMemory: boolean): void {
  // 限制页缓存到约 4MB，防止多会话长开后内存暴涨。
  exec("PRAGMA cache_size = -4000;")
  // 禁用 mmap，避免 Android/Termux 或 32/64 位进程虚拟内存激增与 SIGBUS。
  exec("PRAGMA mmap_size = 0;")
  exec("PRAGMA temp_store = MEMORY;")
  exec("PRAGMA busy_timeout = 5000;")
  exec("PRAGMA synchronous = NORMAL;")
  if (!isMemory) {
    try {
      exec("PRAGMA auto_vacuum = INCREMENTAL;")
    } catch {
      // 已有库不可变更 auto_vacuum 时忽略
    }
    try {
      exec("PRAGMA journal_mode = WAL;")
    } catch {
      // Android/Termux 部分挂载点不支持 WAL shm，自动退回 DELETE 模式，并提升 synchronous=FULL 防掉电损坏。
      try {
        exec("PRAGMA journal_mode = DELETE;")
        exec("PRAGMA synchronous = FULL;")
      } catch {
        // best effort
      }
    }
  }
}

/**
 * 输入：数据库路径（支持 `:memory:`）。
 * 输出：已配置好低内存 PRAGMA 与 FTS5 探测的 `SqliteDatabase`。
 * 预期：父目录不存在时自动递归创建；支持 Bun 与 Node 22+ 双向无缝运行。
 */
export async function openSqlite(dbPath: string): Promise<SqliteDatabase> {
  const isMemory = dbPath === ":memory:"
  if (!isMemory) {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
  }
  const driver = await resolveDriver()
  if (driver.kind === "bun:sqlite") {
    const raw = driver.open(dbPath)
    try {
      applyPragmas((sql) => { raw.exec(sql) }, isMemory)
      const supportsFts5Trigram = probeFts5Trigram((sql) => { raw.exec(sql) })
      if (!isMemory) {
        try {
          chmodSync(dbPath, 0o600)
        } catch {
          // 非 POSIX 文件系统忽略
        }
      }
      return {
        driver: "bun:sqlite",
        supportsFts5Trigram,
        exec: (sql) => { raw.exec(sql) },
        prepare: (sql) => {
          const stmt = raw.query(sql)
          return {
            run: (...params) => stmt.run(...params),
            get: (...params: unknown[]) => {
              const row = stmt.get(...params)
              return (row === null ? undefined : row) as Record<string, unknown> | undefined
            },
            all: (...params: unknown[]) => stmt.all(...params) as Record<string, unknown>[],
          }
        },
        close: () => { raw.close() },
      }
    } catch (error) {
      try {
        raw.close()
      } catch {
        // ignore close error
      }
      throw error
    }
  }

  const raw = driver.open(dbPath)
  try {
    applyPragmas((sql) => { raw.exec(sql) }, isMemory)
    const supportsFts5Trigram = probeFts5Trigram((sql) => { raw.exec(sql) })
    if (!isMemory) {
      try {
        chmodSync(dbPath, 0o600)
      } catch {
        // 非 POSIX 文件系统忽略
      }
    }
    return {
      driver: "node:sqlite",
      supportsFts5Trigram,
      exec: (sql) => { raw.exec(sql) },
      prepare: (sql) => {
        const stmt = raw.prepare(sql)
        return {
          run: (...params) => stmt.run(...params),
          get: (...params: unknown[]) => stmt.get(...params) as Record<string, unknown> | undefined,
          all: (...params: unknown[]) => stmt.all(...params) as Record<string, unknown>[],
        }
      },
      close: () => { raw.close() },
    }
  } catch (error) {
    try {
      raw.close()
    } catch {
      // ignore close error
    }
    throw error
  }
}
