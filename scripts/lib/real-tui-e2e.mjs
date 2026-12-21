/**
 * 输入：真实 OpenCode PTY 会话配置（终端尺寸、工作目录、隔离环境种子钩子等）。
 * 输出：基于 Bun.spawn PTY + @xterm/headless 2D 虚拟屏的真实 TUI E2E 测试框架。
 * 预期：直接拉起真实 `opencode --standalone`，通过真实 ANSI 键序列驱动交互，
 *       读取当前可见的 2D 虚拟终端屏幕做对齐、防碰撞、焦点与纯键盘闭环断言。
 */

import { strict as assert } from "node:assert"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import xterm from "@xterm/headless"

import { resolveMessages } from "../../src/i18n/index.ts"

const { Terminal } = xterm

/** 常用逻辑按键名到标准 xterm/VT ANSI 字节序列的映射。 */
export const KEY_SEQUENCES = {
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  enter: "\r",
  return: "\r",
  esc: "\x1b",
  escape: "\x1b",
  tab: "\t",
  "shift+tab": "\x1b[Z",
  backspace: "\x7f",
  delete: "\x1b[3~",
  home: "\x1b[H",
  end: "\x1b[F",
  pageup: "\x1b[5~",
  pagedown: "\x1b[6~",
  space: " ",
  "ctrl+a": "\x01",
  "ctrl+c": "\x03",
  "ctrl+d": "\x04",
  "ctrl+e": "\x05",
  "ctrl+k": "\x0b",
  "ctrl+s": "\x13",
  "ctrl+u": "\x15",
  "ctrl+w": "\x17",
}

/**
 * 输入：无。
 * 输出：兼容中英文宿主 locale 的文案匹配工具 `{ copies, shows }`。
 * 预期：优先全串匹配，窄屏截断时回退 8 字符前缀，CI 英文环境与本机中文环境都能稳定断言。
 */
export function createLocaleMatcher() {
  const copies = [resolveMessages("zh"), resolveMessages("en")]
  const shows = (text, pick) =>
    copies.some((copy) => {
      const full = pick(copy)
      if (!full) return false
      if (text.includes(full)) return true
      const prefix = full.slice(0, Math.min(8, full.length))
      return prefix.length > 0 && text.includes(prefix)
    })
  return { copies, shows }
}

/**
 * 输入：单行文本与子串。
 * 输出：该子串在终端中的 0-based 视觉列号（已计入 CJK 双宽字符），找不到返回 -1。
 * 预期：与真实终端渲染列号严格一致，可用于精确断言垂直对齐与防碰撞。
 */
export function visualColumnOf(line, substring) {
  const index = line.indexOf(substring)
  if (index < 0) return -1
  return Bun.stringWidth(line.slice(0, index))
}

/**
 * 输入：当前 2D 屏幕各行、左段标记、右段标记、最小间隔列数与断言标签。
 * 输出：无（失败时抛 AssertionError）。
 * 预期：证明同一行内左右两段文案之间存在至少 `minGap` 列空白，不会粘连或重叠。
 */
export function assertNoCollision(lines, leftToken, rightToken, minGap = 1, label = "no collision") {
  const row = lines.find((line) => line.includes(leftToken) && line.includes(rightToken))
  assert.ok(row, `${label}: expected a line containing both ${JSON.stringify(leftToken)} and ${JSON.stringify(rightToken)}`)
  const leftCol = visualColumnOf(row, leftToken)
  const rightCol = visualColumnOf(row, rightToken)
  const leftEnd = leftCol + Bun.stringWidth(leftToken)
  assert.ok(
    leftEnd + minGap <= rightCol,
    `${label}: collision detected on line ${JSON.stringify(row)} (leftEnd=${leftEnd}, rightCol=${rightCol}, minGap=${minGap})`,
  )
}

/**
 * 输入：真实 OpenCode TUI 会话参数。
 * 输出：封装了 PTY、@xterm/headless 虚拟屏、键盘输入与清理方法的会话句柄。
 * 预期：在完全隔离的临时 HOME/DB/config 中运行真实 `opencode --standalone`，不污染宿主数据。
 */
export async function startRealOpencodeTui(options = {}) {
  const {
    cols = 120,
    rows = 40,
    plugin = process.env.E2E_PLUGIN ?? process.cwd(),
    cwd: initialCwd,
    setupWorkspace,
    extraEnv = {},
    readyTimeoutMs = 25_000,
    tempPrefix = "opencode-e2e-cc-tui-",
  } = options

  const root = await mkdtemp(join(tmpdir(), tempPrefix))
  const configDir = join(root, "config")
  const xdgConfigDir = join(root, "xdg-config")
  for (const dir of ["config", "data", "state", "cache", "xdg-config"]) {
    await mkdir(join(root, dir), { recursive: true })
  }

  let workspaceDir = initialCwd ?? process.cwd()
  if (typeof setupWorkspace === "function") {
    const seeded = await setupWorkspace({ root, homeDir: root, configDir, xdgConfigDir })
    if (typeof seeded === "string" && seeded.length > 0) {
      workspaceDir = seeded
    }
  }

  const config = {
    plugins: [plugin],
    compaction: { auto: false },
    provider: {
      fake: {
        name: "Fake TUI",
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: "http://127.0.0.1:9/v1", apiKey: "test" },
        models: {
          fake: {
            name: "Fake",
            limit: { context: 100_000, output: 2_000 },
            capabilities: { tools: true, input: ["text"], output: ["text"] },
          },
        },
      },
    },
  }

  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    OPENCODE_CONFIG_DIR: configDir,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    OPENCODE_DB: join(root, "opencode.db"),
    OPENCODE_DISABLE_FILEWATCHER: "true",
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_CONFIG_HOME: xdgConfigDir,
    XDG_DATA_HOME: join(root, "data"),
    XDG_STATE_HOME: join(root, "state"),
    TERM: "xterm-256color",
    ...extraEnv,
  }

  const term = new Terminal({
    cols,
    rows,
    convertEol: false,
    allowProposedApi: true,
  })
  const decoder = new TextDecoder()

  const bin = process.env.OPENCODE_BIN ?? "opencode"
  const command =
    process.platform === "win32"
      ? ["cmd.exe", "/d", "/s", "/c", `${bin} --standalone`]
      : [bin, "--standalone"]

  const proc = Bun.spawn(command, {
    terminal: {
      cols,
      rows,
      data(_terminal, data) {
        const chunk = decoder.decode(data, { stream: true })
        if (chunk.length === 0) return
        term.write(chunk)
      },
    },
    env,
    cwd: workspaceDir,
  })

  async function flush() {
    await new Promise((resolve) => {
      term.write("", resolve)
    })
  }

  async function screenLines() {
    await flush()
    const lines = []
    const buffer = term.buffer.active
    for (let y = 0; y < rows; y += 1) {
      const line = buffer.getLine(y)
      lines.push(line ? line.translateToString(true) : "")
    }
    return lines
  }

  async function screenText() {
    return (await screenLines()).join("\n")
  }

  async function dumpScreen(title = "virtual screen") {
    const lines = await screenLines()
    const header = `=== ${title} (${cols}x${rows}) ===`
    const body = lines.map((line, idx) => `${String(idx).padStart(2, "0")} | ${line}`).join("\n")
    return `${header}\n${body}\n=== end ${title} ===`
  }

  async function waitForScreen(predicate, timeoutMs = 10_000, label = "screen condition") {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const lines = await screenLines()
      const text = lines.join("\n")
      if (predicate({ text, lines })) {
        return { text, lines }
      }
      await Bun.sleep(150)
    }
    console.error(await dumpScreen(`TIMEOUT: ${label}`))
    throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`)
  }

  function sendRaw(data) {
    proc.terminal?.write(data)
  }

  async function sendKey(keyName, repeat = 1, delayMs = 80) {
    const seq = KEY_SEQUENCES[keyName.toLowerCase()] ?? keyName
    for (let i = 0; i < repeat; i += 1) {
      sendRaw(seq)
      if (delayMs > 0) await Bun.sleep(delayMs)
    }
  }

  async function type(text, delayMs = 20) {
    if (delayMs <= 0) {
      sendRaw(text)
      return
    }
    for (const ch of text) {
      sendRaw(ch)
      await Bun.sleep(delayMs)
    }
  }

  async function runSlashCommand(commandText, { waitDescription, timeoutMs = 10_000 } = {}) {
    await type(commandText, 15)
    await waitForScreen(
      ({ text }) => text.includes(commandText),
      timeoutMs,
      `slash command input ${commandText}`,
    )
    if (typeof waitDescription === "function") {
      await waitForScreen(({ text }) => waitDescription(text), timeoutMs, `slash command autocomplete ${commandText}`)
    }
    await sendKey("enter", 1, 150)
  }

  async function cleanup() {
    try {
      if (process.platform === "win32") {
        Bun.spawnSync(["taskkill", "/PID", String(proc.pid), "/T", "/F"], {
          stdout: "ignore",
          stderr: "ignore",
        })
      } else {
        proc.kill()
      }
    } catch {
      // 进程可能已经退出
    }
    await Bun.sleep(600)
    try {
      proc.terminal?.close()
    } catch {
      // PTY 可能已经关闭
    }
    try {
      term.dispose()
    } catch {
      // 虚拟终端可能已销毁
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await rm(root, { recursive: true, force: true })
        return
      } catch {
        await Bun.sleep(400)
      }
    }
    console.log(`note: temp dir left behind: ${root}`)
  }

  try {
    await waitForScreen(
      ({ text }) => text.includes("OpenCode") || text.includes("opencode"),
      readyTimeoutMs,
      "OpenCode TUI initial render",
    )
    await Bun.sleep(300)
  } catch (error) {
    await cleanup()
    throw error
  }

  return {
    root,
    configDir,
    xdgConfigDir,
    workspaceDir,
    proc,
    term,
    flush,
    screenLines,
    screenText,
    dumpScreen,
    waitForScreen,
    sendRaw,
    sendKey,
    type,
    runSlashCommand,
    cleanup,
  }
}
