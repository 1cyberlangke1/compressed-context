import { spawn } from "node:child_process"
import type { Readable } from "node:stream"
import { stripVTControlCharacters } from "node:util"

import { PLUGIN_PACKAGE, PLUGIN_VERSION } from "./version.ts"

/** registry 查询超时；超时后按「无法检查更新」处理。 */
export const UPDATE_CHECK_TIMEOUT_MS = 8_000

/** registry 默认地址；测试可用 COMPRESSED_CONTEXT_REGISTRY_URL 指向本地假 registry。 */
const DEFAULT_REGISTRY_URL = "https://registry.npmjs.org"
const REGISTRY_URL_ENV = "COMPRESSED_CONTEXT_REGISTRY_URL"
const OPENCODE_COMMAND = "opencode"
// 固定参数里只有一个包名常量，不拼接任何用户输入。
const UPDATE_ARGS = ["plugin", "update", PLUGIN_PACKAGE] as const

/** 输入：URL 与请求参数；输出：registry 响应。测试可注入避免真实网络。 */
type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** 检查结果。`failed` 的 reason 只用于测试与排查，不直接展示给用户。 */
export type UpdateCheckResult =
  | { readonly kind: "up-to-date"; readonly currentVersion: string; readonly latestVersion: string }
  | { readonly kind: "update-available"; readonly currentVersion: string; readonly latestVersion: string }
  | { readonly kind: "failed"; readonly reason: "network" | "response" | "json" | "version" }

/** 更新执行结果；失败时也带上可直接执行的命令。 */
export type UpdateStartResult =
  | { readonly ok: true; readonly command: string }
  | { readonly ok: false; readonly command: string }

/** 更新进度回调；只接收已经去掉 ANSI 控制符的非空文本行。 */
export type UpdateProgress = (line: string) => void

/** 最小子进程形状；测试可用它注入 stdout/stderr 与完成事件。 */
export interface SpawnedProcess {
  readonly stdout: Readable | null
  readonly stderr: Readable | null
  onError(listener: (error: Error) => void): void
  onClose(listener: (code: number | null) => void): void
}

/** 输入：命令、固定参数与 spawn 选项；输出：子进程句柄。 */
export type SpawnLike = (
  command: string,
  args: readonly string[],
  options: {
    readonly stdio: ["ignore", "pipe", "pipe"]
    readonly detached: boolean
    readonly shell: boolean
    readonly windowsHide: boolean
  },
) => SpawnedProcess

/**
 * 输入：可选的显式地址与环境变量来源。
 * 输出：registry 根地址。
 * 预期：显式地址优先；否则环境变量非空时用它，空值/未设置回退官方地址；
 *       只接受 http/https 的绝对地址，避免把任意字符串拼进请求。
 */
function registryBaseUrl(
  explicit?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const candidate =
    [explicit?.trim(), env[REGISTRY_URL_ENV]?.trim()].find((v) => v !== undefined && v.length > 0) ??
    DEFAULT_REGISTRY_URL
  return isHttpUrl(candidate) ? candidate.replace(/\/+$/, "") : DEFAULT_REGISTRY_URL
}

/** 输入：任意字符串；输出：是否为 http/https 绝对地址。 */
function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

/** 更新检查成功结果的短缓存时长；合并短时间内重复点击，避免反复打 registry。 */
const UPDATE_CACHE_TTL_MS = 60_000

interface FetcherCache {
  readonly inflight: Map<string, Promise<UpdateCheckResult>>
  readonly results: Map<string, { readonly at: number; readonly result: UpdateCheckResult }>
}

/** 按 fetcher 函数引用隔离缓存：生产共享全局 fetch，测试注入独立假 fetcher 自动隔离不串味。 */
const updateCaches = new WeakMap<FetchLike, FetcherCache>()

/** 输入：fetcher；输出：该 fetcher 专属的在途表与短结果缓存。 */
function cacheForFetcher(fetcher: FetchLike): FetcherCache {
  let entry = updateCaches.get(fetcher)
  if (entry === undefined) {
    entry = { inflight: new Map(), results: new Map() }
    updateCaches.set(fetcher, entry)
  }
  return entry
}

/**
 * 输入：可选的当前版本、包名、fetch 实现、超时、registry 地址与是否绕过缓存。
 * 输出：已是最新 / 发现新版本 / 失败。
 * 预期：网络、HTTP、JSON、版本字段异常一律收敛成 `failed`，不抛异常、不泄露原始错误；
 *       版本按数字段比较，本地领先 registry 也算已是最新；
 *       同 fetcher 对同 URL 的并发请求自动合并，成功结果短缓存 60 秒，失败不缓存以允许立即重试。
 */
export async function checkLatestVersion(
  options: {
    readonly currentVersion?: string
    readonly packageName?: string
    readonly fetcher?: FetchLike
    readonly timeoutMs?: number
    readonly registryUrl?: string
    readonly bypassCache?: boolean
  } = {},
): Promise<UpdateCheckResult> {
  const currentVersion = options.currentVersion ?? PLUGIN_VERSION
  const current = parseVersion(currentVersion)
  if (current === undefined) return { kind: "failed", reason: "version" }

  const packageName = options.packageName ?? PLUGIN_PACKAGE
  const url = `${registryBaseUrl(options.registryUrl)}/${encodeURIComponent(packageName)}/latest`
  const fetcher: FetchLike = options.fetcher ?? fetch
  const cache = cacheForFetcher(fetcher)
  const cacheKey = `${url}\0${currentVersion}`

  if (options.bypassCache !== true) {
    const cached = cache.results.get(cacheKey)
    const elapsed = cached !== undefined ? Date.now() - cached.at : -1
    if (cached !== undefined && elapsed >= 0 && elapsed < UPDATE_CACHE_TTL_MS) {
      return cached.result
    }
    const pending = cache.inflight.get(cacheKey)
    if (pending !== undefined) return pending
  }

  const run = async (): Promise<UpdateCheckResult> => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new Error("update check timed out"))
      }, options.timeoutMs ?? UPDATE_CHECK_TIMEOUT_MS)
    })

    try {
      let response: Response
      try {
        response = await Promise.race([
          fetcher(url, {
            signal: controller.signal,
            headers: { accept: "application/json" },
          }),
          timeout,
        ])
      } catch {
        return { kind: "failed", reason: "network" }
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined)
        return { kind: "failed", reason: "response" }
      }

      let payload: unknown
      try {
        payload = await Promise.race([response.json(), timeout])
      } catch {
        return { kind: "failed", reason: controller.signal.aborted ? "network" : "json" }
      }

      const latestVersion = readVersion(payload)
      const latest = latestVersion === undefined ? undefined : parseVersion(latestVersion)
      if (latestVersion === undefined || latest === undefined) {
        return { kind: "failed", reason: "version" }
      }

      const result: UpdateCheckResult =
        compareVersions(latest, current) > 0
          ? { kind: "update-available", currentVersion, latestVersion }
          : { kind: "up-to-date", currentVersion, latestVersion }
      cache.results.set(cacheKey, { at: Date.now(), result })
      if (cache.results.size > 32) {
        const oldest = cache.results.keys().next()
        if (oldest.done !== true) cache.results.delete(oldest.value)
      }
      return result
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  const promise = run()
  cache.inflight.set(cacheKey, promise)
  try {
    return await promise
  } finally {
    if (cache.inflight.get(cacheKey) === promise) cache.inflight.delete(cacheKey)
  }
}

/**
 * 输入：registry 返回的任意 JSON。
 * 输出：非空的 version 字符串，否则 undefined。
 * 预期：只看 `version` 字段，数字/对象/null 等都视为非法。
 */
function readVersion(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null) return undefined
  const value = (payload as Record<string, unknown>)["version"]
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

/**
 * 输入：版本字符串。
 * 输出：数字段数组；不是 `x.y.z` 形态时返回 undefined。
 * 预期：忽略 `v` 前缀与 `-pre`/`+build` 后缀；只做数字比较，不引入 semver 依赖。
 */
function parseVersion(value: string): readonly [number, number, number] | undefined {
  const core = value.trim().replace(/^v/i, "").split(/[-+]/, 1)[0] ?? ""
  const parts = core.split(".")
  if (parts.length !== 3 || !parts.every((part) => /^\d+$/.test(part))) return undefined
  const [major, minor, patch] = parts.map((part) => Number.parseInt(part, 10))
  if (
    major === undefined || minor === undefined || patch === undefined ||
    !Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)
  ) {
    return undefined
  }
  return [major, minor, patch]
}

/** 输入：两个三段数字版本；输出：正数表示 a 更新。 */
function compareVersions(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

/** 输入：无；输出：失败提示里展示的固定命令。 */
export function updateCommandLine(): string {
  return `${OPENCODE_COMMAND} ${UPDATE_ARGS.join(" ")}`
}

/**
 * 输入：可选的假 spawn 与进度回调。
 * 输出：更新命令结束后的成功/失败结果。
 * 预期：只运行 `opencode plugin update <固定包名>`；stdout/stderr 按行去 ANSI 后报告；
 *       不读取 stdin、不创建可见控制台，同步抛错或异步 error 都返回失败与可执行命令。
 */
export function startUpdate(
  options: { readonly spawn?: SpawnLike; readonly onProgress?: UpdateProgress } = {},
): Promise<UpdateStartResult> {
  const command = updateCommandLine()
  const spawnProcess: SpawnLike =
    options.spawn ??
    ((program, args, spawnOptions) => {
      const child = spawn(program, args, spawnOptions)
      return {
        stdout: child.stdout,
        stderr: child.stderr,
        onError(listener) {
          child.once("error", listener)
        },
        onClose(listener) {
          child.once("close", (code) => {
            listener(code)
          })
        },
      }
    })

  return new Promise((resolve) => {
    let settled = false
    const flush: (() => void)[] = []
    const finish = (result: UpdateStartResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    const emit = (line: string): void => {
      const text = cleanProgressLine(line)
      if (text === "") return
      try {
        options.onProgress?.(text)
      } catch {
        // UI 回调失败不能中断已经开始的更新。
      }
    }
    const consume = (stream: Readable | null): void => {
      if (stream === null) return
      const decoder = new TextDecoder()
      let pending = ""
      const drain = (final: boolean): void => {
        pending += final ? decoder.decode() : ""
        const lines = pending.split(/\r\n|\r|\n/)
        pending = final ? "" : (lines.pop() ?? "")
        for (const line of lines) emit(line)
      }
      stream.on("data", (chunk: Buffer | string) => {
        pending += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })
        drain(false)
      })
      stream.on("end", () => {
        drain(true)
      })
      stream.on("error", () => {
        drain(true)
      })
      flush.push(() => {
        drain(true)
      })
    }

    try {
      const child = spawnProcess(OPENCODE_COMMAND, UPDATE_ARGS, {
        stdio: ["ignore", "pipe", "pipe"],
        // Windows 的 detached 会创建独立控制台，可能闪出 cmd 窗口。
        detached: process.platform !== "win32",
        // Windows 上 opencode 通常是 .cmd，必须交给 shell 才能解析。
        shell: process.platform === "win32",
        windowsHide: true,
      })
      consume(child.stdout)
      consume(child.stderr)
      child.onError(() => {
        finish({ ok: false, command })
      })
      child.onClose((code) => {
        for (const done of flush) done()
        finish({ ok: code === 0, command })
      })
    } catch {
      finish({ ok: false, command })
    }
  })
}

/** 输入：子进程输出行；输出：可安全展示的单行文本。预期：移除 ANSI 并限制长度。 */
function cleanProgressLine(value: string): string {
  const text = stripVTControlCharacters(value)
    .replace(/\s+/g, " ")
    .trim()
  if (text.length <= 240) return text
  let end = 237
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return `${text.slice(0, end)}...`
}
