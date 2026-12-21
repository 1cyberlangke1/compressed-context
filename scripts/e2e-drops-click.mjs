#!/usr/bin/env bun
/**
 * 输入：本机 opencode 2.x + bun。
 * 输出：在隔离 HOME/DB/config 里启动真实 TUI，注入一条带结构树的缓存突变记录，
 *       用真实鼠标事件测结构树行的悬浮底色与点击结果。
 * 预期：只读诊断，不改任何产品代码；打印悬浮前后的单元格颜色和点击后屏幕状态。
 *
 * 用法：bun scripts/e2e-drops-click.mjs
 */

import { Database } from "bun:sqlite"

import { openAiTextResponse } from "./lib/real-server-e2e.mjs"
import {
  createLocaleMatcher,
  displayColumn,
  rowOf,
  startRealOpencodeTui,
} from "./lib/real-tui-e2e.mjs"

const { copies, shows } = createLocaleMatcher()
/** 斜杠补全只显示描述前缀；12 个码点足以避开窄屏截断，同时保持各语言可识别。 */
const commandVisible = (text) =>
  copies.some((copy) =>
    text.includes(Array.from(copy.drops.command.description).slice(0, 12).join("")),
  )

const fake = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async (request) => {
    const url = new URL(request.url)
    if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 })
    const body = await request.json()
    return openAiTextResponse({ stream: body?.stream === true, id: "chatcmpl-drops-click", content: "ok" })
  },
})

const session = await startRealOpencodeTui({
  tempPrefix: "opencode-e2e-drops-click-",
  model: "fake/fake",
  providerBaseURL: `http://127.0.0.1:${String(fake.port)}/v1`,
  readyPredicate: ({ text }) => /Ask anything|ctrl\+p commands/.test(text),
  readyTimeoutMs: 30_000,
  readyDelayMs: 0,
  beforeCleanup() {
    fake.stop(true)
  },
})

/** 输入：sessionID；输出：写入的 key；预期：把带树的 drop 塞进插件 storage。 */
function seedDrop(sessionID) {
  const key = `plugin:${Array.from(new TextEncoder().encode("compressed-context"))
    .map((byte) => `00${byte.toString(16).padStart(2, "0")}`)
    .join("")}:cache:drops:${sessionID}`
  const drop = {
    messageID: "msg_probe",
    at: Date.now(),
    kind: "primary",
    prevMessageID: "msg_prev",
    prompt: 1000,
    hit: 400,
    hitRate: 40,
    prevPrompt: 1000,
    prevHit: 900,
    prevHitRate: 90,
    dropPp: 50,
    cause: "history",
    breakPoint: { segment: "messages[1]", offset: 1, before: "AAAA", after: "AABA" },
    outline: [{ key: "messages[0]", chars: 10 }],
    tree: [
      {
        key: "messages",
        chars: 100,
        children: [{ key: "[0]", chars: 50, text: '"hello"', truncated: false }],
      },
      { key: "model", chars: 4, text: '"m"', truncated: false },
    ],
  }
  const db = new Database(session.dbPath)
  try {
    db.run("PRAGMA busy_timeout = 5000")
    db.query("insert or replace into kv (key, value, time_created, time_updated) values (?, ?, ?, ?)").run(
      key,
      JSON.stringify([drop]),
      Date.now(),
      Date.now(),
    )
  } finally {
    db.close()
  }
  return key
}

/** 输入：屏幕行 + 多语言文案数组；输出：第一个命中的行号；找不到 -1。 */
function rowOfAny(screenText, needles) {
  return screenText.split("\n").findIndex((line) => needles.some((needle) => line.includes(needle)))
}

/** 输入：屏幕行 + 多语言文案数组；输出：第一个命中的显示列；找不到 0。 */
function colAny(line, needles) {
  for (const needle of needles) {
    const index = line.indexOf(needle)
    if (index >= 0) return displayColumn(line, index)
  }
  return 0
}

async function clickUntil(row, line, needles, done, timeoutMs = 6000) {
  const base = colAny(line, needles)
  for (const dx of [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5]) {
    await session.mouseClick(Math.max(0, base + dx), row, 400)
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      if (done(await session.screenText())) return dx
      await Bun.sleep(200)
    }
  }
  return undefined
}

try {
  /** 输入：无；输出：DB 里最新的 sessionID 或 undefined。 */
  const readSessionID = () => {
    try {
      const db = new Database(session.dbPath, { readonly: true })
      try {
        const sessions = db.query("select id from session_v2 order by rowid desc limit 1").all()
        return sessions[0]?.id
      } finally {
        db.close()
      }
    } catch {
      return undefined
    }
  }

  // 插件 setup 异步完成前 prompt 会被宿主忽略。先让 /cache-drops 补全描述出现，
  // 用插件自身注册结果作为就绪状态，再清掉探测命令。
  session.sendRaw("/cache-drops")
  await session.waitForScreen(({ text }) => commandVisible(text), 15_000, "plugin TUI ready")
  session.sendRaw("\u0003")
  await session.waitForScreen(
    ({ text }) => !text.includes("/cache-drops") && !commandVisible(text),
    10_000,
    "probe command cleared",
  )

  // 先产生一个会话。
  session.sendRaw("hello")
  // 输入框必须先把字符渲染出来，回车才代表提交完整文本。
  await session.waitForScreen(({ text }) => text.includes("hello"), 10_000, "prompt text visible")
  session.sendRaw("\r")
  // 会话落库是提交成功的稳定状态，不依赖响应正文里的短词。
  await session.waitForScreen(() => typeof readSessionID() === "string", 30_000, "session created in DB")
  const sessionID = readSessionID()
  console.log(`session: ${sessionID}`)
  console.log(`seeded: ${seedDrop(sessionID)}`)

  // 打开缓存突变弹窗。
  session.sendRaw("/cache-drops")
  await session.waitForScreen(({ text }) => commandVisible(text), 15_000, "/cache-drops command reachable")
  session.sendRaw("\r")
  await session.waitForScreen(({ text }) => shows(text, (c) => c.drops.structure), 20_000, "drops dialog opened")

  // 先验证文本上的鼠标处理（esc）是否生效：点了应该关掉弹窗。
  let text = await session.screenText()
  const escLabels = copies.map((c) => c.drops.closeLabel)
  const escRow = rowOfAny(text, escLabels)
  const escLine = text.split("\n")[escRow] ?? ""
  await session.mouseClick(colAny(escLine, escLabels), escRow, 200)
  await session.waitForScreen(
    ({ text: next }) => !shows(next, (c) => c.drops.panelTitle),
    5_000,
    "esc text click closes dialog",
  )
  console.log("esc text click closes dialog: true")

  // 重新打开弹窗，测结构树标题的展开。
  session.sendRaw("/cache-drops")
  await session.waitForScreen(({ text: next }) => commandVisible(next), 15_000, "/cache-drops reachable on reopen")
  session.sendRaw("\r")
  await session.waitForScreen(({ text: next }) => shows(next, (c) => c.drops.structure), 20_000, "drops dialog reopened")

  const structureLabels = copies.map((c) => c.drops.structure)
  text = await session.screenText()
  let row = rowOfAny(text, structureLabels)
  let line = text.split("\n")[row] ?? ""
  const headerDx = await clickUntil(row, line, structureLabels, (value) => value.includes("messages (1)"))
  console.log(`header expand dx=${String(headerDx)}`)
  if (headerDx === undefined) {
    console.error(await session.dumpScreen("after header click"))
    throw new Error("tree header click did nothing")
  }

  const expandedScreen = await session.waitForScreen(
    ({ lines }) => lines.some((value) => value.includes("messages (")),
    5_000,
    "messages row visible after expand",
  )
  row = expandedScreen.lines.findIndex((value) => value.includes("messages ("))
  line = expandedScreen.lines[row] ?? ""

  // 树：点有子节点的行（messages）应该展开，而不是打开内容。
  const parentCol = displayColumn(line, Math.max(0, line.indexOf("messages")))
  console.log(`parent row=${String(row)} col=${String(parentCol)} line=${JSON.stringify(line)}`)
  let expandedTree = false
  for (let dx = -2; dx <= 14; dx += 1) {
    await session.mouseClick(Math.max(0, parentCol + dx), row, 400)
    const state = await session.screenText()
    if (state.includes("[0]")) {
      expandedTree = true
      console.log(`expand at dx=${String(dx)}`)
      break
    }
    if (shows(state, (c) => c.drops.nodeTitle)) {
      console.log(`dx=${String(dx)} opened content instead of expanding`)
      session.sendRaw("\u001b")
      await session.waitForScreen(({ text: next }) => !shows(next, (c) => c.drops.nodeTitle), 3_000, "node modal closed")
      break
    }
  }
  console.log(`parent row expands: ${String(expandedTree)}`)
  if (!expandedTree) throw new Error("parent row did not expand")

  // 树：悬浮整行，比较背景色。
  text = await session.screenText()
  const modelRow = rowOf(text, "model")
  const bgBefore = await session.cellBg(5, modelRow)
  await session.mouseMove(5, modelRow, 300)
  const bgAfter = await session.cellBg(5, modelRow)
  console.log(`hover bg: ${bgBefore} -> ${bgAfter}`)
  if (bgBefore === bgAfter) throw new Error("hover did not change row background")

  // 树：点叶子文字（不是行首）打开完整内容。
  const modelLine = (await session.screenLines())[modelRow] ?? ""
  const labelCol = displayColumn(modelLine, Math.max(0, modelLine.indexOf("model")))
  await session.mouseClick(labelCol, modelRow, 200)
  await session.waitForScreen(
    ({ text: next }) => shows(next, (c) => c.drops.nodeTitle),
    5_000,
    "clicking leaf node opens content",
  )
  console.log(`click label opens content: true (x=${String(labelCol)})`)
} finally {
  await session.cleanup()
}
