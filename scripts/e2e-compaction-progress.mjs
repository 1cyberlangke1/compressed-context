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
import { writeFile } from "node:fs/promises"
import { join } from "node:path"

import { openAiTextResponse } from "./lib/real-server-e2e.mjs"
import {
  createLocaleMatcher,
  isSummaryRequest,
  startRealOpencodeTui,
} from "./lib/real-tui-e2e.mjs"

const { copies } = createLocaleMatcher()
const showsCompacting = (text) =>
  copies.some((copy) => text.includes(`${copy.progress.compacting} `) && text.includes("→[T1]"))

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

const fake = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async (request) => {
    const url = new URL(request.url)
    if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 })
    const body = await request.json()
    fakeStats.total += 1
    const stream = body?.stream === true

    if (isSummaryRequest(body)) {
      summaryRequests += 1
      fakeStats.summary += 1
      // 暂挂第一次摘要响应，让测试稳定捕捉真实侧栏进度条渲染，兜底 25 秒自动放行避免死锁。
      if (summaryRequests === 1) {
        await Promise.race([summaryGate, Bun.sleep(25_000)])
      }
      return openAiTextResponse({ stream, id: "chatcmpl-progress-e2e", content: SUMMARY })
    }

    const messages = Array.isArray(body?.messages) ? body.messages : []
    const userCount = messages.filter((message) => message?.role === "user").length
    if (userCount >= 1) fakeStats.user1 += 1
    if (userCount >= 2) fakeStats.user2 += 1
    const reply = userCount >= 2 ? "second turn done" : "first turn done"
    return openAiTextResponse({ stream, id: "chatcmpl-progress-e2e", content: reply })
  },
})

const session = await startRealOpencodeTui({
  tempPrefix: "opencode-e2e-compaction-progress-",
  model: "fake/fake",
  providerBaseURL: `http://127.0.0.1:${String(fake.port)}/v1`,
  readyPredicate: ({ text }) => /Ask anything|ctrl\+p commands/.test(text) && text.includes("Fake"),
  readyTimeoutMs: 30_000,
  readyDelayMs: 0,
  async setupWorkspace({ configDir }) {
    await writeFile(
      join(configDir, "compressed-context.json"),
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
  },
  beforeCleanup() {
    releaseSummary()
    fake.stop(true)
  },
})

try {
  // 1. 灌入足够长的首轮上下文 + 第二轮对话，使首轮进入可折叠的历史区间
  const filler = `please remember this context ${"filler-context ".repeat(400)}`
  session.sendRaw(filler)
  await Bun.sleep(600)
  session.sendRaw("\r")
  {
    const start = Date.now()
    let lastSubmit = start
    let retries = 0
    let done = false
    while (Date.now() - start < 60_000) {
      if ((await session.screenText()).includes("first turn done")) {
        done = true
        break
      }
      if (fakeStats.user1 === 0 && retries < 5 && Date.now() - lastSubmit >= 5_000) {
        session.sendRaw("\r")
        lastSubmit = Date.now()
        retries += 1
      }
      await Bun.sleep(250)
    }
    if (!done) {
      console.error(await session.dumpScreen("first turn timeout"))
      console.error("=== fake stats ===", JSON.stringify(fakeStats))
      throw new Error("first turn did not complete")
    }
  }
  await session.waitForScreen(({ text }) => !/interrupt/i.test(text), 10_000, "first turn idle")
  await Bun.sleep(400)

  session.sendRaw("second turn please")
  await Bun.sleep(400)
  session.sendRaw("\r")
  {
    const start = Date.now()
    let lastSubmit = start
    let retries = 0
    let done = false
    while (Date.now() - start < 30_000) {
      if ((await session.screenText()).includes("second turn done")) {
        done = true
        break
      }
      if (fakeStats.user2 === 0 && retries < 5 && Date.now() - lastSubmit >= 4_000) {
        session.sendRaw("\r")
        lastSubmit = Date.now()
        retries += 1
      }
      await Bun.sleep(250)
    }
    if (!done) {
      console.error(await session.dumpScreen("second turn timeout"))
      console.error("=== fake stats ===", JSON.stringify(fakeStats))
      throw new Error("second turn did not complete")
    }
  }
  await session.waitForScreen(({ text }) => !/interrupt/i.test(text), 10_000, "second turn idle")
  await Bun.sleep(400)

  // 2. 先通过命令面板打开侧栏（OpenCode 默认收起侧栏），确保 CompactionProgressPanel 挂载可见
  session.sendRaw("\u0010")
  await Bun.sleep(800)
  session.sendRaw("sidebar")
  await Bun.sleep(800)
  session.sendRaw("\r")
  await Bun.sleep(1200)

  // 3. 通过命令面板触发真实 Compact（走 handleCompaction -> summarizeInstruction -> summaryGate）
  session.sendRaw("\u0010")
  await Bun.sleep(800)
  session.sendRaw("compact")
  await Bun.sleep(800)
  session.sendRaw("\r")

  await session.waitForScreen(() => summaryRequests >= 1, 30_000, "compaction summary request arrived")

  // 4. 断言真实侧栏屏幕上真的渲染出了压缩炫彩进度条（标题 + 阶段 + 进度格 + 百分比）
  const { text: midScreen } = await session.waitForScreen(
    ({ text }) => showsCompacting(text) && (text.includes("█") || text.includes("░")) && /\d{1,3}%/.test(text),
    15_000,
    "compaction progress bar visible on real TUI sidebar",
  )
  assert.ok(showsCompacting(midScreen), "progress bar title should show compacting -> [T1]")
  assert.ok(midScreen.includes("█") || midScreen.includes("░"), "progress bar cells should render")
  assert.ok(/\d{1,3}%/.test(midScreen), "progress bar percentage should render")

  // 5. 放行摘要响应，等待压缩结束，断言进度条自动隐藏且新摘要块落盘显示
  releaseSummary()
  await session.waitForScreen(({ text }) => !showsCompacting(text), 20_000, "compaction progress bar hidden")
  await session.waitForScreen(({ text }) => text.includes("Progress E2E Block"), 20_000, "summary block visible")

  console.log("e2e-compaction-progress ok: real TUI rendered live progress bar and hid on completion")
} finally {
  await session.cleanup()
}
