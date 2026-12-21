#!/usr/bin/env bun
/**
 * 输入：本机 opencode 2.x + bun。
 * 输出：在隔离 HOME/DB/config 里启动真实 TUI，让假 provider 触发一次 compress 生成摘要块，
 *       再用鼠标点开块、点 ✎ 进编辑器，改正文并保存。
 * 预期：不读写日常使用的 OpenCode 数据；保存后插件 storage 里的块正文真的变了。
 *
 * 用法：bun scripts/e2e-block-edit.mjs
 */

import { strict as assert } from "node:assert"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Database } from "bun:sqlite"

import { openAiTextResponse, openAiToolCallResponse } from "./lib/real-server-e2e.mjs"
import {
  createLocaleMatcher,
  displayColumn,
  isSummaryRequest,
  rowOf,
  startRealOpencodeTui,
} from "./lib/real-tui-e2e.mjs"

const { copies, shows } = createLocaleMatcher()

/** 摘要正文：超过 markdown 最短长度，且比原文小。 */
const SUMMARY = `# Editable block
## Goal
verify the block editor
## Facts
${"- zeta fact ".repeat(30)}`

/** 是否已经给过压缩工具调用。 */
let toolCalled = false

/** 假 provider 收到的各类请求计数，用于判断提问是否真正送达以及失败诊断。 */
const fakeStats = { total: 0, toolUser1: 0, toolUser2: 0, summary: 0 }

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
      fakeStats.summary += 1
      return openAiTextResponse({ stream, id: "chatcmpl-block-edit", content: SUMMARY })
    }
    // 只有真正带 compress 工具的那次 agent 请求才回工具调用；
    // 标题生成等辅助请求没有工具，回工具调用会被宿主当成无效响应。
    const messages = Array.isArray(body?.messages) ? body.messages : []
    const userCount = messages.filter((message) => message?.role === "user").length
    const hasCompressTool = JSON.stringify(body?.tools ?? []).includes('"compress"')
    if (hasCompressTool && userCount >= 1) fakeStats.toolUser1 += 1
    if (hasCompressTool && userCount >= 2) fakeStats.toolUser2 += 1
    // 第一条消息还没有可压缩的历史，等第二条提问时再调用 compress。
    if (hasCompressTool && !toolCalled && userCount >= 2) {
      toolCalled = true
      return openAiToolCallResponse({
        stream,
        id: "chatcmpl-block-edit-tool",
        name: "compress",
        args: { markdown: SUMMARY },
        callID: "call_compress_1",
      })
    }
    return openAiTextResponse({ stream, id: "chatcmpl-block-edit", content: "block is ready" })
  },
})

const session = await startRealOpencodeTui({
  tempPrefix: "opencode-e2e-block-edit-",
  // 必须显式钉住模型，否则 TUI 会用它的默认免费模型，请求根本到不了假 provider。
  model: "fake/fake",
  providerBaseURL: `http://127.0.0.1:${String(fake.port)}/v1`,
  readyPredicate: ({ text }) => /Ask anything|ctrl\+p commands/.test(text) && text.includes("Fake"),
  readyTimeoutMs: 30_000,
  readyDelayMs: 0,
  async setupWorkspace({ configDir }) {
    // 侧栏只留摘要分区，避免缓存图表把块列表挤出屏幕（e2e 要按坐标点击块行）。
    await writeFile(
      join(configDir, "compressed-context.json"),
      JSON.stringify({
        showCacheChart: false,
        showCacheLog: false,
        showSummaries: true,
        summariesExpanded: true,
      }),
      "utf8",
    )
  },
  beforeCleanup() {
    fake.stop(true)
  },
})

/** 输入：无；输出：DB 里 compression:state 的原始文本。 */
async function readStateText() {
  if (!(await Bun.file(session.dbPath).exists())) return ""
  const db = new Database(session.dbPath, { readonly: true })
  try {
    db.run("PRAGMA busy_timeout = 5000")
    const rows = db.query("select value from kv where key like '%:compression:state:%'").all()
    return rows.map((row) => String(row.value)).join("\n")
  } catch {
    return ""
  } finally {
    db.close()
  }
}

try {
  // 1. 先灌长上下文（compress 要求原文 ≥5000 字符），第二条提问时假 provider 调 compress。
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
      if ((await session.screenText()).includes("block is ready")) {
        done = true
        break
      }
      // 慢速 CI 上粘贴大段文本后首次回车可能被吞掉；未收到首个请求时补发回车。
      if (fakeStats.toolUser1 === 0 && retries < 5 && Date.now() - lastSubmit >= 5_000) {
        session.sendRaw("\r")
        lastSubmit = Date.now()
        retries += 1
      }
      await Bun.sleep(250)
    }
    if (!done) {
      console.error(await session.dumpScreen("first turn timeout"))
      console.error("=== fake stats ===", JSON.stringify({ ...fakeStats, toolCalled }))
      throw new Error("first turn did not complete")
    }
  }
  // 等首轮收尾空闲（不再显示 interrupt 提示），避免第二轮回车落在首轮收尾窗口里。
  await session.waitForScreen(({ text }) => !/interrupt/i.test(text), 10_000, "first turn idle")
  await Bun.sleep(500)
  session.sendRaw("now compress")
  await Bun.sleep(400)
  session.sendRaw("\r")

  {
    const start = Date.now()
    let lastSubmit = start
    let retries = 0
    let stored = false
    while (Date.now() - start < 90_000) {
      if ((await readStateText()).includes('"id":"b1"')) {
        stored = true
        break
      }
      // 若第二轮请求还没到达假 provider 且输入框里仍留着 "now compress"，补发回车重试提交。
      if (
        !toolCalled &&
        fakeStats.toolUser2 === 0 &&
        retries < 5 &&
        Date.now() - lastSubmit >= 5_000 &&
        (await session.screenText()).includes("now compress")
      ) {
        session.sendRaw("\r")
        lastSubmit = Date.now()
        retries += 1
      }
      await Bun.sleep(500)
    }
    if (!stored) {
      console.error(await session.dumpScreen("compressed block not stored"))
      console.error("=== fake stats ===", JSON.stringify({ ...fakeStats, toolCalled }))
      console.error("=== state ===", (await readStateText()).slice(0, 800))
      throw new Error("compressed block was not stored")
    }
  }

  // 2. 侧栏默认是收起的：用命令面板打开（session.sidebar.toggle），再等块行出现。
  if (rowOf(await session.screenText(), "b1 :") < 0) {
    session.sendRaw("\u0010")
    await Bun.sleep(800)
    session.sendRaw("sidebar")
    await Bun.sleep(800)
    session.sendRaw("\r")
    await Bun.sleep(1200)
  }
  const { text: listScreen } = await session.waitForScreen(
    ({ text }) => rowOf(text, "b1 :") >= 0,
    30_000,
    "summary block row visible",
  )
  const blockRow = rowOf(listScreen, "b1 :")
  const blockLine = listScreen.split("\n")[blockRow] ?? ""
  const blockColumn = displayColumn(blockLine, blockLine.indexOf("b1 :"))
  await session.mouseClick(Math.max(0, blockColumn), blockRow, 250)

  const { text: readerScreen } = await session.waitForScreen(
    ({ text }) => rowOf(text, "esc") >= 0 && text.includes("✎"),
    15_000,
    "reader dialog opened",
  )

  // 3. 点 ✎ 进编辑器（✎ 在 esc 左边一格）。
  const escRow = rowOf(readerScreen, "esc")
  const escLine = readerScreen.split("\n")[escRow] ?? ""
  const escColumn = escLine.indexOf("esc")
  const editColumn = escLine.lastIndexOf("✎")
  const editX = editColumn >= 0 ? displayColumn(escLine, editColumn) : displayColumn(escLine, escColumn) - 2
  let editing = false
  // ✎ 很窄，允许左右各差一格。
  for (const dx of [0, -1, 1, -2]) {
    await session.mouseClick(editX + dx, escRow, 250)
    try {
      await session.waitForScreen(({ text }) => shows(text, (copy) => copy.blockEditor.hint), 4_000, "editor open")
      editing = true
      break
    } catch {
      // 尝试下一个偏移
    }
  }
  if (!editing) {
    console.error(await session.dumpScreen("editor did not open"))
    throw new Error("editor did not open")
  }

  // 4. 正文预填了原内容：直接打字（光标在开头）再点保存按钮。
  session.sendRaw("ZMARK")
  await session.waitForScreen(({ text }) => text.includes("ZMARK"), 4_000, "ZMARK visible in editor")
  const editorScreen = await session.screenText()
  /** 输入：超时；输出：状态里是否已经出现改动标记。 */
  const waitSaved = async (timeoutMs) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if ((await readStateText()).includes("ZMARK")) return true
      await Bun.sleep(250)
    }
    return false
  }

  // 依次尝试三个入口，并把真正生效的那个打印出来（真实终端里 ctrl+s 可能被流控吞掉）。
  let saved = false
  if (!saved) {
    session.sendRaw("\x13")
    saved = await waitSaved(2_500)
    if (saved) console.log("saved via ctrl+s")
  }
  if (!saved) {
    session.sendRaw("\u001bs")
    saved = await waitSaved(2_500)
    if (saved) console.log("saved via alt+s")
  }
  if (!saved) {
    // 保存按钮的文案也取自语言文件，避免改文案就假红。
    for (const copy of copies) {
      const row = rowOf(editorScreen, copy.blockEditor.save)
      if (row < 0) continue
      const line = editorScreen.split("\n")[row] ?? ""
      const column = line.indexOf(copy.blockEditor.save)
      if (column < 0) continue
      await session.mouseClick(displayColumn(line, column), row, 250)
      break
    }
    saved = await waitSaved(5_000)
    if (saved) console.log("saved via save button")
  }
  if (!saved) {
    console.error(await session.dumpScreen("edited block not persisted"))
    console.error("=== state ===", (await readStateText()).slice(0, 800))
    throw new Error("edited block was not persisted")
  }

  // 保存成功必须有可见反馈（toast）。
  await session.waitForScreen(
    ({ text }) => shows(text, (copy) => copy.blockEditor.saved),
    8_000,
    "save toast appeared",
  )

  assert.ok(toolCalled, "fake provider must have served the compress call")
  console.log("case passed: real TUI block edit persists through the plugin RPC")
} finally {
  await session.cleanup()
}
