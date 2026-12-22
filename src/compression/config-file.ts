import { randomUUID } from "node:crypto"
import { chmod, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises"
import { dirname } from "node:path"
import { applyEdits, modify, parse, printParseErrorCode, type ParseError } from "jsonc-parser"

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** 配置文件根对象；只接受 JSON 对象。 */
export type ConfigValues = Record<string, unknown>

/** Windows 上 rename 撞上瞬时占用（杀软/索引器/读进程）时值得重试的错误码。 */
const RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"])

/** rename 重试退避序列；总时长约 1.3 秒，覆盖典型扫描窗口。 */
const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80, 160, 320]

/**
 * 输入：文本；输出：剥掉末尾 NUL（\u0000）后的文本。
 * 预期：JSON 里 NUL 永远不合法；实测出现过文件末尾被追加一个 NUL 导致全局配置整层
 *       解析失败、保存也跟着失败的事故（jsonc 报 InvalidCharacter at 文件末尾）。
 *       读路径统一在这里自愈，下次保存会把坏字节从磁盘上永久清掉。
 */
function stripTrailingNulls(text: string): string {
  let end = text.length
  while (end > 0 && text.charCodeAt(end - 1) === 0) end -= 1
  return end === text.length ? text : text.slice(0, end)
}

/** 单个配置文件的读取错误。 */
export interface ConfigError {
  readonly path: string
  readonly message: string
}

/** 多层配置合并结果；errors 中的层被跳过，不阻断其他层。 */
export interface ConfigReadResult {
  readonly values: ConfigValues
  readonly errors: readonly ConfigError[]
}

/** 写入结果；失败时 error 可直接展示。 */
export type ConfigWriteResult = { readonly ok: true } | { readonly ok: false; readonly error: string }

/** 输入：任意值；输出：是否是普通对象。 */
function isRecord(value: unknown): value is ConfigValues {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 输入：未知异常；输出：是否 ENOENT。 */
function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"
}

/** 输入：JSONC 文本 + 路径；输出：对象或解析错误。预期：末尾 NUL 先自愈再解析。 */
function parseConfig(text: string, path: string): { readonly value?: ConfigValues; readonly error?: ConfigError } {
  const errors: ParseError[] = []
  const parsed: unknown = parse(stripTrailingNulls(text), errors, { allowTrailingComma: true })
  const first = errors[0]
  if (first !== undefined) {
    return {
      error: {
        path,
        message: `JSONC parse failed: ${printParseErrorCode(first.error)} at ${first.offset.toString()}`,
      },
    }
  }
  if (!isRecord(parsed)) {
    return { error: { path, message: "config root must be a JSON object" } }
  }
  return { value: parsed }
}

/** 输入：文件路径；输出：解析后的对象与自愈后的原文，缺失视为空对象并标记 missing。预期：避免写前二次读盘。 */
async function readConfigFile(
  path: string,
): Promise<{
  readonly value?: ConfigValues
  readonly text?: string
  readonly missing?: boolean
  readonly error?: ConfigError
}> {
  let raw: string
  try {
    raw = await readFile(path, "utf8")
  } catch (error) {
    if (isNotFound(error)) return { value: {}, text: "{}", missing: true }
    return { error: { path, message: errorMessage(error) } }
  }
  const parsed = parseConfig(raw, path)
  return parsed.error !== undefined ? parsed : { ...parsed, text: stripTrailingNulls(raw) }
}

const UNSAFE_CONFIG_KEYS = new Set(["__proto__", "constructor", "prototype"])

/** 输入：下层 + 上层；输出：深合并结果。预期：对象递归合并，数组与标量整体替换，跳过原型污染键。 */
function mergeConfig(base: ConfigValues, next: ConfigValues): ConfigValues {
  const result: ConfigValues = { ...base }
  for (const [key, value] of Object.entries(next)) {
    if (UNSAFE_CONFIG_KEYS.has(key)) continue
    const previous = result[key]
    result[key] = isRecord(previous) && isRecord(value) ? mergeConfig(previous, value) : value
  }
  return result
}

/**
 * 输入：配置路径（低→高优先级）。
 * 输出：合并后的对象与每个坏层的错误。
 * 预期：缺失文件跳过；解析失败的层跳过，不让一个坏文件清空全部设置。
 */
export async function readMergedConfig(paths: readonly string[]): Promise<ConfigReadResult> {
  let values: ConfigValues = {}
  const errors: ConfigError[] = []
  for (const path of paths) {
    const read = await readConfigFile(path)
    if (read.error !== undefined) {
      errors.push(read.error)
      continue
    }
    if (read.value !== undefined) values = mergeConfig(values, read.value)
  }
  return { values, errors }
}

/** 输入：两个值；输出：是否深度相等。预期：只用于设置里的 JSON 值。 */
function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((value, index) => deepEqual(value, right[index]))
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left)
    if (leftKeys.length !== Object.keys(right).length) return false
    return leftKeys.every((key) => Object.hasOwn(right, key) && deepEqual(left[key], right[key]))
  }
  return false
}

/**
 * 输入：当前值 + 目标值。
 * 输出：只包含变化键的补丁；没有变化返回 undefined。
 * 预期：对象递归比较，数组整体替换；缺失键也写入。
 */
export function diffConfig(current: ConfigValues, next: ConfigValues): ConfigValues | undefined {
  const patch: ConfigValues = {}
  for (const [key, value] of Object.entries(next)) {
    if (UNSAFE_CONFIG_KEYS.has(key)) continue
    const previous = current[key]
    if (deepEqual(previous, value)) continue
    if (isRecord(previous) && isRecord(value)) {
      const nested = diffConfig(previous, value)
      if (nested !== undefined) patch[key] = nested
      continue
    }
    patch[key] = value
  }
  return Object.keys(patch).length === 0 ? undefined : patch
}

/** 输入：补丁；输出：叶子路径列表。预期：用于 jsonc-parser 逐键修改。 */
function flattenPatch(patch: ConfigValues, prefix: readonly string[] = []): { path: string[]; value: unknown }[] {
  const leaves: { path: string[]; value: unknown }[] = []
  for (const [key, value] of Object.entries(patch)) {
    const path = [...prefix, key]
    if (isRecord(value) && Object.keys(value).length > 0) {
      leaves.push(...flattenPatch(value, path))
      continue
    }
    leaves.push({ path, value })
  }
  return leaves
}

/**
 * 输入：当前值 + 目标值 + 前缀。
 * 输出：只存在于当前值、在目标值里消失的叶子路径。
 * 预期：对象递归；数组与标量整体比较；用于删除配置里的条目。
 */
export function diffRemovedPaths(
  current: ConfigValues,
  next: ConfigValues,
  prefix: readonly string[] = [],
): string[][] {
  const removed: string[][] = []
  for (const [key, value] of Object.entries(current)) {
    if (UNSAFE_CONFIG_KEYS.has(key)) continue
    const path = [...prefix, key]
    if (!Object.hasOwn(next, key)) {
      removed.push(path)
      continue
    }
    const target = next[key]
    if (isRecord(value) && isRecord(target)) removed.push(...diffRemovedPaths(value, target, path))
  }
  return removed
}

/** 输入：配置文件路径 + jsonc 变更清单；输出：成功或错误。预期：保留注释与格式，单次读盘后原子写入。 */
async function editConfigFile(
  path: string,
  edits: readonly { readonly path: readonly string[]; readonly value: unknown }[],
  missingAsEmpty: boolean,
): Promise<ConfigWriteResult> {
  if (edits.length === 0) return { ok: true }
  const read = await readConfigFile(path)
  if (read.error !== undefined) return { ok: false, error: read.error.message }
  if (read.missing === true && !missingAsEmpty) return { ok: true }

  const original = read.missing === true ? "{}" : (read.text ?? "{}")
  let text = original
  for (const edit of edits) {
    text = applyEdits(
      text,
      modify(text, [...edit.path], edit.value, {
        formattingOptions: { insertSpaces: true, tabSize: 2 },
      }),
    )
  }
  if (read.missing !== true && text === original) return { ok: true }
  const validated = parseConfig(text, path)
  if (validated.error !== undefined) return { ok: false, error: validated.error.message }
  return writeTextAtomic(path, text)
}

/** 输入：目标文件路径 + 要删除的键路径；输出：成功或错误。预期：保留注释与格式，单次读盘后原子写入。 */
export function removeConfigValues(
  path: string,
  paths: readonly (readonly string[])[],
): Promise<ConfigWriteResult> {
  return editConfigFile(
    path,
    paths.map((keyPath) => ({ path: keyPath, value: undefined })),
    false,
  )
}

/**
 * 输入：配置文件路径 + 只含变化键的补丁。
 * 输出：成功或错误。
 * 预期：保留注释与格式；解析失败绝不覆盖；单次读盘后先写临时文件再替换。
 */
export function writeConfigValues(path: string, patch: ConfigValues): Promise<ConfigWriteResult> {
  return editConfigFile(path, flattenPatch(patch), true)
}

/**
 * 输入：目标路径 + 文本；输出：写入结果。
 * 预期：先写唯一临时文件再 rename；Windows 瞬时占用按退避重试，仍拒绝才退回 copy。
 *       写完读回比对做完整性校验，不一致时直接覆写重试一次，仍失败就报错，绝不静默留下坏文件。
 */
async function writeTextAtomic(path: string, text: string): Promise<ConfigWriteResult> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const temp = `${path}.${process.pid.toString()}.${randomUUID()}.tmp`
    try {
      await mkdir(dirname(path), { recursive: true })
      let mode: number | undefined
      try {
        mode = (await stat(path)).mode
      } catch {
        // 目标不存在：使用系统默认权限。
      }
      await writeSynced(temp, text, mode)
      await renameWithRetry(temp, path)
      await syncDirectory(path)
      if (await writtenMatches(path, text)) return { ok: true }
    } catch (error) {
      if (attempt === 1) return { ok: false, error: errorMessage(error) }
    } finally {
      await rm(temp, { force: true }).catch(() => undefined)
    }
  }
  return { ok: false, error: `config write verification failed: ${path}` }
}

/** 输入：临时文件 + 文本 + 可选权限；输出：无；预期：写完并 fsync 后才返回。 */
async function writeSynced(temp: string, text: string, mode?: number): Promise<void> {
  const handle = await open(temp, "w")
  try {
    await handle.writeFile(text, "utf8")
    await handle.sync()
  } finally {
    await handle.close()
  }
  if (mode !== undefined) {
    await chmod(temp, mode).catch(() => undefined)
  }
}

/** 输入：目标路径；输出：无；预期：尽力 fsync 目录，平台不支持时静默跳过。 */
async function syncDirectory(path: string): Promise<void> {
  try {
    const handle = await open(dirname(path), "r")
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch {
    // Windows 对目录句柄支持不完整；文件本身已 fsync。
  }
}

/** 输入：from → to；输出：rename 成功或抛出。预期：Windows 上被瞬时占用拒绝时按退避序列重试。 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error ? String(error.code) : ""
      if (attempt >= RENAME_RETRY_DELAYS_MS.length || !RENAME_RETRY_CODES.has(code)) throw error
      const delay = RENAME_RETRY_DELAYS_MS[attempt]
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
}

/** 输入：路径 + 期望文本；输出：磁盘内容与期望是否完全一致。 */
async function writtenMatches(path: string, text: string): Promise<boolean> {
  try {
    return (await readFile(path, "utf8")) === text
  } catch {
    return false
  }
}

/** 输入：低→高路径；输出：最接近的高优先级已存在文件；都不存在返回第一个（全局）。 */
export async function nearestExistingConfig(paths: readonly string[]): Promise<string | undefined> {
  for (let index = paths.length - 1; index >= 0; index -= 1) {
    const path = paths[index]
    if (path === undefined) continue
    try {
      await stat(path)
      return path
    } catch {
      // 不存在：继续往低优先级找
    }
  }
  return paths[0]
}
