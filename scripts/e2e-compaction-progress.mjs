#!/usr/bin/env bun
/**
 * 输入：本机 opencode 2.x + bun。
 * 输出：在隔离 HOME/DB/config 里启动真实 TUI，触发一次真实 compaction 并由假 provider 暂挂摘要响应，
 *       验证侧栏实时渲染出压缩炫彩进度条（标题、阶段跃迁、进度格、百分比），放行后进度条自动消失。
 * 预期：不读写日常使用的 OpenCode 数据；端到端验证后端 compactionProgress 事件到真实 TUI 渲染全链路。
 *
 * 用法：bun scripts/e2e-compaction-progress.mjs
 */

import { strict as assert } from "node:assert"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Terminal } from "@xterm/headless"

import { resolveMessages } from "../src/i18n/index.ts"

const copies = [resolveMessages("zh"), resolveMessages("en")]
const showsCompacting = (text) =>
  copies.some((copy) => text.includes(`${copy.progress.compacting} `) && text.includes("→[T1]"))

const repo = process.cwd()
const root = await mkdtemp(join(tmpdir(), "opencode-e2e-compaction-progress-"))
for (const dir of ["config", "data", "state", "cache", "xdg-config"]) {
  await mkdir(join(root, dir), { recursive: true })
}

await writeFile(
  join(root, "config", "compressed-context.json"),
  JSON.stringify({
    showCompactionProgress: true,
    showCacheChart: false,
    showCacheLog: false,
    showSummaries: true,
    summariesExpanded: true,
    summaryFormat: "markdown",
  }),
  "utf8",
)

const SUMMARY = `# Progress E2E Block
## Goal
verify live compaction progress bar in real TUI
## Facts
${"- progress e2e fact ".repeat(30)}`

let summaryRequests = 0
let releaseSummary = () => {}
const summaryGate = new Promise((resolve) => {
  releaseSummary = resolve
})
const fakeStats = { total: 0, user1: 0, user2: 0, summary: 0 }

function isSummaryRequest(body) {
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

function textStream(text) {
  const chunk = (delta, finish) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-progress-e2e",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "fake",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`
  return `${chunk({ role: "assistant", content: text }, null)}${chunk({}, "stop")}data: [DONE]\n\n`
}

function textResponse(text) {
  return {
    id: "chatcmpl-progress-e2e",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: "fake",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
  }
}

const fake = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async (request) => {
    const url = new URL(request.url)
    if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 })
    const body = await request.json()
    fakeStats.total += 1
    const headers = { "content-type": "text/event-stream" }
    const stream = body?.stream === true

    if (isSummaryRequest(body)) {
      summaryRequests += 1
      fakeStats.summary += 1
      // 暂挂第一次摘要响应，让测试稳定捕捉真实侧栏进度条渲染，兜底 25 秒自动放行避免死锁。
      if (summaryRequests === 1) {
        await Promise.race([summaryGate, Bun.sleep(25_000)])
      }
      return stream ? new Response(textStream(SUMMARY), { headers }) : Response.json(textResponse(SUMMARY))
    }

    const messages = Array.isArray(body?.messages) ? body.messages : []
    const userCount = messages.filter((message) => message?.role === "user").length
    if (userCount >= 1) fakeStats.user1 += 1
    if (userCount >= 2) fakeStats.user2 += 1
    const reply = userCount >= 2 ? "second turn done" : "first turn done"
    return stream
      ? new Response(textStream(reply), { headers })
      : Response.json(textResponse(reply))
  },
})

const config = {
  plugins: [repo],
  compaction: { auto: false },
  model: "fake/fake",
  provider: {
    fake: {
      name: "Fake Progress TUI",
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: `http://127.0.0.1:${String(fake.port)}/v1`, apiKey: "test" },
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
  OPENCODE_CONFIG_DIR: join(root, "config"),
  OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  OPENCODE_DB: join(root, "opencode.db"),
  OPENCODE_DISABLE_FILEWATCHER: "true",
  OPENCODE_DISABLE_MODELS_FETCH: "true",
  XDG_CACHE_HOME: join(root, "cache"),
  XDG_CONFIG_HOME: join(root, "xdg-config"),
  XDG_DATA_HOME: join(root, "data"),
  XDG_STATE_HOME: join(root, "state"),
  TERM: "xterm-256color",
}

const screen = new Terminal({ cols: 120, rows: 40, scrollback: 0, allowProposedApi: true })

const bin = process.env.OPENCODE_BIN ?? "opencode"
const command =
  process.platform === "win32"
    ? ["cmd.exe", "/d", "/s", "/c", `${bin} --standalone`]
    : [bin, "--standalone"]

const proc = Bun.spawn(command, {
  terminal: {
    cols: 120,
    rows: 40,
    data(_terminal, data) {
      screen.write(new TextDecoder().decode(data))
    },
  },
  env,
  cwd: repo,
})

function plain() {
  const buffer = screen.buffer.active
  return Array.from({ length: screen.rows }, (_, row) =>
    buffer.getLine(row)?.translateToString(true) ?? "",
  ).join("\n")
}

async function waitFor(predicate, timeoutMs) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (predicate(plain())) return true
    await Bun.sleep(200)
  }
  return false
}

async function cleanup() {
  releaseSummary()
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
  await Bun.sleep(800)
  try {
    proc.terminal?.close()
  } catch {
    // PTY 可能已经关闭
  }
  try {
    fake.stop(true)
  } catch {
    // 已经停止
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
      await Bun.sleep(500)
    }
  }
  console.log(`note: temp dir left behind: ${root}`)
}

try {
  const ready = await waitFor((text) => /Ask anything|ctrl\+p commands/.test(text), 30_000)
  if (!ready) {
    console.log("=== screen ===")
    console.log(plain())
    throw new Error("TUI did not render in 30s")
  }

  // 1. 灌入足够长的首轮上下文 + 第二轮对话，使首轮进入可折叠的历史区间
  const filler = `please remember this context ${"filler-context ".repeat(400)}`
  proc.terminal?.write(filler)
  await Bun.sleep(600)
  proc.terminal?.write("\r")
  const firstTurnReady = await (async () => {
    const start = Date.now()
    let lastSubmit = start
    let retries = 0
    while (Date.now() - start < 60_000) {
      if (plain().includes("first turn done")) return true
      if (fakeStats.user1 === 0 && retries < 5 && Date.now() - lastSubmit >= 5_000) {
        proc.terminal?.write("\r")
        lastSubmit = Date.now()
        retries += 1
      }
      await Bun.sleep(250)
    }
    return false
  })()
  if (!firstTurnReady) {
    console.log("=== screen ===")
    console.log(plain())
    console.log("=== fake stats ===", JSON.stringify(fakeStats))
    throw new Error("first turn did not complete")
  }
  await waitFor((text) => !/interrupt/i.test(text), 10_000)
  await Bun.sleep(400)

  proc.terminal?.write("second turn please")
  await Bun.sleep(400)
  proc.terminal?.write("\r")
  const secondTurnReady = await (async () => {
    const start = Date.now()
    let lastSubmit = start
    let retries = 0
    while (Date.now() - start < 30_000) {
      if (plain().includes("second turn done")) return true
      if (fakeStats.user2 === 0 && retries < 5 && Date.now() - lastSubmit >= 4_000) {
        proc.terminal?.write("\r")
        lastSubmit = Date.now()
        retries += 1
      }
      await Bun.sleep(250)
    }
    return false
  })()
  if (!secondTurnReady) {
    console.log("=== screen ===")
    console.log(plain())
    console.log("=== fake stats ===", JSON.stringify(fakeStats))
    throw new Error("second turn did not complete")
  }
  await waitFor((text) => !/interrupt/i.test(text), 10_000)
  await Bun.sleep(400)

  // 2. 先通过命令面板打开侧栏（OpenCode 默认收起侧栏），确保 CompactionProgressPanel 挂载可见
  proc.terminal?.write("\u0010")
  await Bun.sleep(800)
  proc.terminal?.write("sidebar")
  await Bun.sleep(800)
  proc.terminal?.write("\r")
  await Bun.sleep(1200)

  // 3. 通过命令面板触发真实 Compact（走 handleCompaction -> summarizeInstruction -> summaryGate）
  proc.terminal?.write("\u0010")
  await Bun.sleep(800)
  proc.terminal?.write("compact")
  await Bun.sleep(800)
  proc.terminal?.write("\r")

  const compactStarted = await (async () => {
    const start = Date.now()
    while (Date.now() - start < 30_000) {
      if (summaryRequests >= 1) return true
      await Bun.sleep(200)
    }
    return false
  })()
  if (!compactStarted) {
    console.log("=== screen ===")
    console.log(plain())
    console.log("=== fake stats ===", JSON.stringify(fakeStats))
    throw new Error("compaction summary request did not arrive in 30s")
  }

  // 4. 断言真实侧栏屏幕上真的渲染出了压缩炫彩进度条（标题 + 阶段 + 进度格 + 百分比）
  const barVisible = await waitFor(
    (text) => showsCompacting(text) && (text.includes("█") || text.includes("░")) && /\d{1,3}%/.test(text),
    15_000,
  )
  const midScreen = plain()
  if (!barVisible) {
    console.log("=== screen during compaction ===")
    console.log(midScreen)
    throw new Error("compaction progress bar did not appear on real TUI sidebar")
  }
  assert.ok(showsCompacting(midScreen), "progress bar title should show compacting -> [T1]")
  assert.ok(midScreen.includes("█") || midScreen.includes("░"), "progress bar cells should render")
  assert.ok(/\d{1,3}%/.test(midScreen), "progress bar percentage should render")

  // 4. 放行摘要响应，等待压缩结束，断言进度条自动隐藏且新摘要块落盘显示
  releaseSummary()
  const barHidden = await waitFor((text) => !showsCompacting(text), 20_000)
  if (!barHidden) {
    console.log("=== screen after compaction ===")
    console.log(plain())
    throw new Error("compaction progress bar did not hide after compaction finished")
  }
  const blockShown = await waitFor((text) => text.includes("Progress E2E Block"), 20_000)
  if (!blockShown) {
    console.log("=== screen after compaction (block missing) ===")
    console.log(plain())
    throw new Error("summary block did not appear after compaction finished")
  }

  console.log("e2e-compaction-progress ok: real TUI rendered live progress bar and hid on completion")
} finally {
  await cleanup()
}
