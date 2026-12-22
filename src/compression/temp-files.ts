import { createHash, randomUUID } from "node:crypto"
import { readdir, stat, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** 临时文件名统一前缀；启动清理只碰这个前缀。 */
export const TEMP_FILE_PREFIX = "compressed-context-"
/** 默认保留 24 小时；设置可以覆盖。 */
const DEFAULT_TEMP_FILE_MAX_AGE_MS = 24 * 60 * 60 * 1000
/** 单次解压默认最多保留多少个文件。 */
export const DEFAULT_TEMP_FILE_CAP = 50

export interface TempFileStoreOptions {
  /** 临时目录；默认 os.tmpdir()。 */
  readonly directory?: string
  /** 文件名前缀；默认 compressed-context-。 */
  readonly prefix?: string
  /** 超过这个年龄的文件会被 sweep 删除；默认 24 小时。 */
  readonly maxAgeMs?: number
  /** 写入后最多保留多少个文件；默认 50。 */
  readonly cap?: number
  /** 当前时间来源；测试可注入固定时钟。 */
  readonly now?: () => number
}

/** 解压临时文件的读写、按会话删除和过期清理；全部异步，避免大文件阻塞事件循环。 */
export interface TempFileStore {
  /** 输入：会话 + 块 + 正文 + 上限；输出：临时文件路径。 */
  writeText(sessionID: string, blockID: string, body: string, cap?: number): Promise<string>
  /** 输入：会话 + 块 + 序号 + base64 + 文件名 + 上限；输出：临时文件路径。 */
  writeMedia(
    sessionID: string,
    blockID: string,
    index: number,
    data: string,
    filename: string | undefined,
    cap?: number,
    protectedPath?: string,
  ): Promise<string>
  /** 输入：会话；输出：删除的文件数；预期：跨进程也能按文件名前缀找到该会话的文件。 */
  deleteSession(sessionID: string): Promise<number>
  /** 输入：无；输出：删除的文件数；预期：只删 mtime 超过 maxAgeMs 的残留文件。 */
  sweep(): Promise<number>
}

/** 输入：会话；输出：短且稳定的文件名标记；预期：不把原始 sessionID 写进磁盘。 */
function sessionToken(sessionID: string): string {
  return createHash("sha256").update(sessionID).digest("hex").slice(0, 12)
}

/** 输入：任意片段；输出：只含文件系统安全字符的片段。 */
function safePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "-")
}

/**
 * 输入：可选的目录/前缀/保留期/上限/时钟。
 * 输出：TempFileStore。
 * 预期：不在内存里维护文件列表；每次按目录前缀扫描，所以进程重启后仍能清理和按会话删除。
 */
export function createTempFileStore(options: TempFileStoreOptions = {}): TempFileStore {
  const directory = options.directory ?? tmpdir()
  const prefix = options.prefix ?? TEMP_FILE_PREFIX
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_TEMP_FILE_MAX_AGE_MS
  const defaultCap = options.cap ?? DEFAULT_TEMP_FILE_CAP
  const now = options.now ?? Date.now

  /** 输入：可选前缀；输出：当前目录下匹配前缀的文件路径；目录不可读时返回空数组。 */
  const listFiles = async (matchPrefix = prefix): Promise<string[]> => {
    try {
      const entries = await readdir(directory, { withFileTypes: true })
      const out: string[] = []
      for (const entry of entries) {
        if (entry.isFile() && entry.name.startsWith(matchPrefix)) {
          out.push(join(directory, entry.name))
        }
      }
      return out
    } catch {
      return []
    }
  }

  /** 输入：会话；输出：属于该会话的临时文件路径。预期：单次目录扫描按前缀直接过滤。 */
  const sessionFiles = (sessionID: string): Promise<string[]> => listFiles(`${prefix}${sessionToken(sessionID)}-`)

  /** 输入：文件路径；输出：成功删除的数量。预期：单个文件失败不影响其余。 */
  const removeFiles = async (paths: readonly string[]): Promise<number> => {
    let removed = 0
    for (const path of paths) {
      try {
        await unlink(path)
        removed += 1
      } catch {
        // best effort
      }
    }
    return removed
  }

  /**
   * 输入：会话 ID + 上限。
   * 输出：无。
   * 预期：只淘汰该会话自己的文件；未超限时直接跳过所有 stat 系统调用。
   */
  const enforceCap = async (
    sessionID: string,
    cap: number,
    protectedPaths: readonly string[] = [],
  ): Promise<void> => {
    if (!Number.isFinite(cap) || cap <= 0) return
    const protectedSet = new Set(protectedPaths)
    const allPaths = await sessionFiles(sessionID)
    if (allPaths.length <= cap) return
    const paths = allPaths.filter((path) => !protectedSet.has(path))
    const keepBudget = Math.max(0, cap - (allPaths.length - paths.length))
    if (paths.length <= keepBudget) return
    const stats = await Promise.all(
      paths.map(async (path) => {
        try {
          return { path, mtimeMs: (await stat(path)).mtimeMs }
        } catch {
          // 已被外部清理或权限问题：跳过
          return undefined
        }
      }),
    )
    const entries = stats.filter((entry): entry is { path: string; mtimeMs: number } => entry !== undefined)
    if (entries.length <= keepBudget) return
    entries.sort((left, right) => left.mtimeMs - right.mtimeMs)
    await removeFiles(entries.slice(0, entries.length - keepBudget).map((entry) => entry.path))
  }

  const writeText = async (
    sessionID: string,
    blockID: string,
    body: string,
    cap = defaultCap,
  ): Promise<string> => {
    const name = `${prefix}${sessionToken(sessionID)}-${safePart(blockID).slice(0, 64)}-${randomUUID()}.txt`
    const path = join(directory, name)
    await writeFile(path, body, { encoding: "utf8", mode: 0o600 })
    await enforceCap(sessionID, cap, [path])
    return path
  }

  const writeMedia = async (
    sessionID: string,
    blockID: string,
    index: number,
    data: string,
    filename: string | undefined,
    cap = defaultCap,
    protectedPath?: string,
  ): Promise<string> => {
    const safeName = (filename ?? "").replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 80)
    const suffix = safeName.length > 0 ? `-${safeName}` : ""
    const name =
      `${prefix}${sessionToken(sessionID)}-${safePart(blockID).slice(0, 64)}-media-${index.toString()}` +
      `${suffix}-${randomUUID()}.bin`
    const path = join(directory, name)
    await writeFile(path, Buffer.from(data, "base64"), { mode: 0o600 })
    await enforceCap(sessionID, cap, protectedPath !== undefined ? [path, protectedPath] : [path])
    return path
  }

  /** 输入：会话；输出：删除的文件数；预期：跨进程也能按文件名前缀找到该会话的文件。 */
  const deleteSession = async (sessionID: string): Promise<number> =>
    removeFiles(await sessionFiles(sessionID))

  const sweep = async (): Promise<number> => {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) return 0
    const cutoff = now() - maxAgeMs
    if (!Number.isFinite(cutoff)) return 0
    let removed = 0
    for (const path of await listFiles()) {
      try {
        if ((await stat(path)).mtimeMs >= cutoff) continue
        await unlink(path)
        removed += 1
      } catch {
        // best effort
      }
    }
    return removed
  }

  return { writeText, writeMedia, deleteSession, sweep }
}
