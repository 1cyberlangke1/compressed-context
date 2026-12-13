import { existsSync, statSync, watch, type FSWatcher } from "node:fs"
import { stat } from "node:fs/promises"
import { basename, dirname, resolve } from "node:path"

/** 默认文件变更防抖时间（毫秒）。 */
const DEFAULT_DEBOUNCE_MS = 100

/** 忽略本进程自身写入的有效期（毫秒）。 */
const SELF_SAVED_TTL_MS = 1000

/** 配置文件监听器选项。 */
export interface SettingsWatcherOptions {
  /** 要监听的配置文件绝对路径列表。 */
  readonly files: readonly string[]
  /** 配置文件发生改变（非本进程写入）时的回调。 */
  readonly onChange: (changedPath: string) => void | Promise<void>
  /** 防抖等待毫秒数；默认 100ms。 */
  readonly debounceMs?: number | undefined
}

/** 配置文件监听器句柄。 */
export interface SettingsWatcher {
  /** 标记某个文件刚刚由本进程写入，忽略近期内的变动事件。 */
  markSelfSaved(filePath: string): void
  /** 释放所有目录监听器并清理定时器。 */
  dispose(): void
}

/**
 * 输入：stat 结果（mtimeMs + size）。
 * 输出：指纹字符串。
 * 预期：同一文件未被写入时指纹不变；写入后 mtimeMs 或 size 至少一项变化。
 */
export function statFingerprint(stats: { readonly mtimeMs: number; readonly size: number }): string {
  return `${stats.mtimeMs.toString()}:${stats.size.toString()}`
}

/**
 * 输入：上次指纹与本次指纹（stat 失败时本次为 undefined）。
 * 输出：文件是否真的变了。
 * 预期：两者都存在且相等 → 未变；本次不存在但上次存在 → 删除也算变化；
 *       上次不存在、本次出现 → 变化；两者皆无 → 未变。
 */
export function fingerprintChanged(
  previous: string | undefined,
  current: string | undefined,
): boolean {
  if (previous === current) return false
  if (previous === undefined && current === undefined) return false
  return true
}

/**
 * 输入：文件路径列表 + 上次指纹表（会被原地更新）。
 * 输出：指纹确实变化了的文件路径列表。
 * 预期：异步 stat 逐个比对 (mtimeMs, size)；未变化的文件不出现在结果里，
 *       避免目录里无关文件变动（filename 为 null 的平台）触发重载风暴。
 */
export async function collectChangedFiles(
  paths: readonly string[],
  fingerprints: Map<string, string>,
): Promise<string[]> {
  const changed: string[] = []
  for (const filePath of paths) {
    let current: string | undefined
    try {
      current = statFingerprint(await stat(filePath))
    } catch {
      current = undefined
    }
    const previous = fingerprints.get(filePath)
    if (!fingerprintChanged(previous, current)) continue
    if (current === undefined) fingerprints.delete(filePath)
    else fingerprints.set(filePath, current)
    changed.push(filePath)
  }
  return changed
}

/**
 * 输入：一个 FSWatcher。
 * 输出：无。
 * 预期：挂上 error 监听吞掉文件系统错误，避免监听器错误冒泡打挂宿主；
 *       错误后 watcher 由 dispose 统一关闭，不做自动重挂（上层重启时重建）。
 */
export function guardWatcherError(watcher: FSWatcher): void {
  watcher.on("error", () => {
    // best effort：监听失败只意味着这次外部变更可能漏检，不影响主流程。
  })
}

function nearestExistingDir(dir: string): string | undefined {
  let current = resolve(dir)
  for (;;) {
    if (existsSync(current)) return current
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

/**
 * 监听一组配置文件所在目录的变动。
 *
 * 输入：目标文件路径、变动回调、可选防抖时间。
 * 输出：带有 markSelfSaved 与 dispose 的监听句柄。
 * 预期：
 *   1. 提取所有目标文件的 dirname 去重，在存在的目录（或最近的已存在父目录）上挂载 fs.watch。
 *   2. filename 是具体名字时只认目标 basename，无关文件直接忽略；
 *      filename 为 null 时才用异步 stat 指纹逐个核对（且只认指纹真变了的）。
 *   3. 过滤本进程 markSelfSaved 的事件，避免自回环；过期标记随用随清，集合保持有界。
 */
export function watchConfigFiles(options: SettingsWatcherOptions): SettingsWatcher {
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS
  const targetFiles = new Map<string, string>() // resolved path -> basename
  const targetDirs = new Set<string>()
  const watchDirs = new Set<string>()
  const selfSavedAt = new Map<string, number>()
  // 启动时同步取一次指纹作为基线（只在构造时发生一次）；热路径全部走异步 stat。
  const fingerprints = new Map<string, string>()

  for (const file of options.files) {
    const fullPath = resolve(file)
    const name = basename(fullPath)
    const dir = dirname(fullPath)
    targetFiles.set(fullPath, name)
    targetDirs.add(dir)
    const existing = nearestExistingDir(dir)
    if (existing !== undefined) watchDirs.add(existing)
    try {
      fingerprints.set(fullPath, statFingerprint(statSync(fullPath)))
    } catch {
      // 文件尚不存在：无基线指纹，首次出现即视为变化。
    }
  }

  const watchers: FSWatcher[] = []
  const attachedDirs = new Set<string>()
  // 目标目录尚未存在时，记下其缺失目录名（如 `.opencode`），父目录捕获到该子目录创建后立刻补挂监听并核对指纹。
  const pendingDirNames = new Set<string>()
  let timer: NodeJS.Timeout | undefined
  let pendingFile: string | undefined

  const refreshPendingDirs = (): void => {
    pendingDirNames.clear()
    for (const targetDir of targetDirs) {
      if (attachedDirs.has(targetDir)) continue
      let current = targetDir
      while (!existsSync(current)) {
        const parent = dirname(current)
        if (parent === current) break
        if (existsSync(parent)) {
          pendingDirNames.add(basename(current).toLowerCase())
          break
        }
        current = parent
      }
    }
  }

  const triggerChange = (): void => {
    timer = undefined
    const file = pendingFile
    pendingFile = undefined
    if (file === undefined) return
    void options.onChange(file)
  }

  /** 输入：当前时间；输出：无；预期：删掉已过 self-saved 有效期的标记，让集合有界。 */
  const pruneSelfSaved = (now: number): void => {
    for (const [key, savedAt] of selfSavedAt) {
      if (now - savedAt >= SELF_SAVED_TTL_MS) selfSavedAt.delete(key)
    }
  }

  /**
   * 输入：已确认变化的目标文件；输出：无。
   * 预期：本进程刚写过就更新基线指纹后丢弃；否则防抖合并后触发回调。
   */
  const scheduleIfExternal = (matchedPath: string): void => {
    pruneSelfSaved(Date.now())
    const lastSaved = selfSavedAt.get(matchedPath)
    if (lastSaved !== undefined && Date.now() - lastSaved < SELF_SAVED_TTL_MS) {
      return
    }
    pendingFile = matchedPath
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(triggerChange, debounceMs)
    timer.unref()
  }

  const attachWatchDir = (dir: string): void => {
    if (attachedDirs.has(dir) || !existsSync(dir)) return
    try {
      const watcher = watch(dir, { persistent: false }, (_eventType, filename) => {
        const name = Buffer.isBuffer(filename) ? filename.toString("utf8") : filename

        if (name === null) {
          // 平台未给出文件名时才兜底：补挂新出现的目标目录并异步核对指纹。
          for (const targetDir of targetDirs) attachWatchDir(targetDir)
          refreshPendingDirs()
          void (async () => {
            const changed = await collectChangedFiles([...targetFiles.keys()], fingerprints)
            for (const filePath of changed) scheduleIfExternal(filePath)
          })()
          return
        }
        if (name.length === 0) return

        const lower = name.toLowerCase()
        // 缺失的配置目录刚被创建（例如项目首次创建 `.opencode`）：补挂该目录监听，并检查里面是否已同时写入配置文件。
        if (pendingDirNames.has(lower)) {
          for (const targetDir of targetDirs) {
            const existing = nearestExistingDir(targetDir)
            if (existing !== undefined) attachWatchDir(existing)
          }
          refreshPendingDirs()
          void (async () => {
            const changed = await collectChangedFiles([...targetFiles.keys()], fingerprints)
            for (const filePath of changed) scheduleIfExternal(filePath)
          })()
          return
        }

        // 有具体文件名时先按 basename 排除无关文件（同目录其他写入直接放行）。
        // 通过后核对全部目标的指纹：多个配置层可能共用同一 basename，
        // 事件里的名字分不清是哪一层改的，只有指纹真变了的那层才触发。
        let nameMatched = false
        for (const fileName of targetFiles.values()) {
          if (fileName.toLowerCase() === lower) {
            nameMatched = true
            break
          }
        }
        if (!nameMatched) return

        void (async () => {
          const changed = await collectChangedFiles([...targetFiles.keys()], fingerprints)
          for (const filePath of changed) scheduleIfExternal(filePath)
        })()
      })
      guardWatcherError(watcher)
      watchers.push(watcher)
      attachedDirs.add(dir)
    } catch {
      // 目录无权限或不支持监听时静默忽略，不崩溃
    }
  }

  for (const dir of watchDirs) attachWatchDir(dir)
  refreshPendingDirs()

  return {
    markSelfSaved(filePath: string): void {
      const now = Date.now()
      pruneSelfSaved(now)
      selfSavedAt.set(resolve(filePath), now)
    },
    dispose(): void {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      pendingFile = undefined
      selfSavedAt.clear()
      fingerprints.clear()
      for (const watcher of watchers) {
        try {
          watcher.close()
        } catch {
          // ignore
        }
      }
      watchers.length = 0
    },
  }
}
