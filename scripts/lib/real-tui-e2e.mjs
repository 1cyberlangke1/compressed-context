/**
 * 输入：真实 OpenCode PTY 会话配置（终端尺寸、工作目录、隔离环境种子钩子等）。
 * 输出：基于 Bun.spawn PTY + @xterm/headless 2D 虚拟屏的真实 TUI E2E 测试框架。
 * 预期：直接拉起真实 `opencode --standalone`，通过真实 ANSI 键序列与 SGR 鼠标事件驱动交互，
 *       读取当前可见的 2D 虚拟终端屏幕做对齐、防碰撞、焦点与端到端闭环断言。
 */

import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import xterm from "@xterm/headless"

import { resolveMessages } from "../../src/i18n/index.ts"

const { Terminal } = xterm

/** 常用逻辑按键名到标准 xterm/VT ANSI 字节序列的映射。 */
const KEY_SEQUENCES = {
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
  "ctrl+p": "\x10",
  "ctrl+s": "\x13",
  "ctrl+u": "\x15",
  "ctrl+w": "\x17",
}

/** 输入：终端文本 + 期望文案；输出：忽略换行/空格后是否包含。 */
export function hasText(text, expected) {
  return text.replace(/\s+/g, "").includes(expected.replace(/\s+/g, ""))
}

/** 输入：屏幕文本 + 关键字；输出：首个命中的行号；找不到返回 -1。 */
export function rowOf(screenText, needle) {
  return screenText.split("\n").findIndex((line) => line.includes(needle))
}

/** 输入：屏幕行 + 字符下标；输出：终端显示列（CJK/emoji 占两列）。 */
export function displayColumn(line, index) {
  return Bun.stringWidth(line.slice(0, index))
}

/** 输入：请求体；输出：是否是插件的摘要生成请求。 */
export function isSummaryRequest(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  return messages.some((message) => {
    const text =
      typeof message?.content === "string"
        ? message.content
        : Array.isArray(message?.content)
          ? message.content.map((part) => part?.text ?? "").join("\n")
          : ""
    return text.includes("Return ONLY markdown")
  })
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
 * 输入：真实 OpenCode TUI 会话参数。
 * 输出：封装了 PTY、@xterm/headless 虚拟屏、键盘/鼠标输入与清理方法的会话句柄。
 * 预期：在完全隔离的临时 HOME/DB/config 中运行真实 `opencode --standalone`，不污染宿主数据。
 */
export async function startRealOpencodeTui(options = {}) {
  const {
    cols = 120,
    rows = 40,
    plugin = process.env.E2E_PLUGIN ?? process.cwd(),
    bin: binOverride,
    cwd: initialCwd,
    model,
    providerBaseURL = "http://127.0.0.1:9/v1",
    configContent,
    setupWorkspace,
    extraEnv = {},
    readyPredicate = ({ text }) => text.includes("OpenCode") || text.includes("opencode"),
    readyTimeoutMs = 25_000,
    readyDelayMs = 300,
    beforeCleanup: optionBeforeCleanup,
    tempPrefix = "opencode-e2e-cc-tui-",
  } = options

  const root = await mkdtemp(join(tmpdir(), tempPrefix))
  const configDir = join(root, "config")
  const xdgConfigDir = join(root, "xdg-config")
  const dbPath = join(root, "opencode.db")
  for (const dir of ["config", "data", "state", "cache", "xdg-config"]) {
    await mkdir(join(root, dir), { recursive: true })
  }

  let workspaceDir = initialCwd ?? process.cwd()
  let workspaceEnv = {}
  let workspaceBeforeCleanup
  if (typeof setupWorkspace === "function") {
    const seeded = await setupWorkspace({ root, homeDir: root, configDir, xdgConfigDir, dbPath })
    if (typeof seeded === "string" && seeded.length > 0) {
      workspaceDir = seeded
    } else if (seeded && typeof seeded === "object") {
      if (typeof seeded.workspaceDir === "string" && seeded.workspaceDir.length > 0) {
        workspaceDir = seeded.workspaceDir
      }
      if (seeded.extraEnv && typeof seeded.extraEnv === "object") {
        workspaceEnv = seeded.extraEnv
      }
      if (typeof seeded.beforeCleanup === "function") {
        workspaceBeforeCleanup = seeded.beforeCleanup
      }
    }
  }

  const defaultConfig = {
    plugins: [plugin],
    compaction: { auto: false },
    ...(model ? { model } : {}),
    provider: {
      fake: {
        name: "Fake TUI",
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: providerBaseURL, apiKey: "test" },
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
    ...(configContent === null
      ? {}
      : {
          OPENCODE_CONFIG_CONTENT:
            typeof configContent === "string"
              ? configContent
              : JSON.stringify(configContent ?? defaultConfig),
        }),
    OPENCODE_DB: dbPath,
    OPENCODE_DISABLE_FILEWATCHER: "true",
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_CONFIG_HOME: xdgConfigDir,
    XDG_DATA_HOME: join(root, "data"),
    XDG_STATE_HOME: join(root, "state"),
    TERM: "xterm-256color",
    ...workspaceEnv,
    ...extraEnv,
  }

  const term = new Terminal({
    cols,
    rows,
    convertEol: false,
    allowProposedApi: true,
  })
  const decoder = new TextDecoder()

  const bin = binOverride ?? process.env.OPENCODE_BIN ?? "opencode"
  const winBin = /\s/.test(bin) ? `"${bin}"` : bin
  const command =
    process.platform === "win32"
      ? ["cmd.exe", "/d", "/s", "/c", `${winBin} --standalone`]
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
      if (await predicate({ text, lines })) {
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

  /** 输入：0 基屏幕坐标；输出：无。预期：发送 SGR 鼠标移动事件。 */
  async function mouseMove(x, y, settleMs = 300) {
    sendRaw(`\x1b[<35;${String(x + 1)};${String(y + 1)}M`)
    if (settleMs > 0) await Bun.sleep(settleMs)
  }

  /** 输入：0 基屏幕坐标；输出：无。预期：发送 SGR 鼠标左键按下+抬起事件。 */
  async function mouseClick(x, y, settleMs = 250) {
    sendRaw(`\x1b[<0;${String(x + 1)};${String(y + 1)}M\x1b[<0;${String(x + 1)};${String(y + 1)}m`)
    if (settleMs > 0) await Bun.sleep(settleMs)
  }

  /** 输入：0 基屏幕坐标；输出：该单元格背景色摘要。 */
  async function cellBg(x, y) {
    await flush()
    const cell = term.buffer.active.getLine(y)?.getCell(x)
    if (cell === undefined) return "none"
    return `${String(cell.getBgColor())}${cell.isBgDefault() ? "(default)" : ""}`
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
    for (const hook of [workspaceBeforeCleanup, optionBeforeCleanup]) {
      if (typeof hook !== "function") continue
      try {
        await hook({ root, configDir, dbPath })
      } catch {
        // 清理钩子失败不阻塞进程与临时目录回收
      }
    }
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
    if (process.env["KEEP"] === "1") {
      console.log(`kept: ${root}`)
      return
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
    await waitForScreen(readyPredicate, readyTimeoutMs, "OpenCode TUI initial render")
    if (readyDelayMs > 0) {
      await Bun.sleep(readyDelayMs)
    }
  } catch (error) {
    await cleanup()
    throw error
  }

  return {
    root,
    configDir,
    xdgConfigDir,
    workspaceDir,
    dbPath,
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
    mouseMove,
    mouseClick,
    cellBg,
    runSlashCommand,
    cleanup,
  }
}
