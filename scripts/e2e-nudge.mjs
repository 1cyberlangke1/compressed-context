#!/usr/bin/env bun
/**
 * 输入：本机 opencode 2.x + bun。
 * 输出：隔离 HOME/DB/config 里启动 OpenCode，用假 provider 捕获两次模型请求。
 * 预期：第二次请求尾部出现 context-reminder；第三次短请求不再出现；system 未被改写；
 *       第二次跨阈值会再次提醒并累加计数；关闭自动压缩后文案改为手动调用。
 *
 * 用法：bun scripts/e2e-nudge.mjs
 */

import { strict as assert } from "node:assert"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"

import {
  createIsolatedEnv,
  openAiTextResponse,
  readPluginKv,
  startIsolatedOpencodeServer,
} from "./lib/real-server-e2e.mjs"

const repo = process.cwd()
const dirs = await createIsolatedEnv("opencode-e2e-nudge-")
const longText = "context ".repeat(2_000)
const requests = []

/** 输入：文本；输出：OpenAI 兼容的 message content 文本。 */
function textOf(message) {
  const content = message?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n")
  }
  return ""
}

const fake = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async (request) => {
    const url = new URL(request.url)
    if (url.pathname === "/v1/models") {
      return Response.json({ object: "list", data: [{ id: "fake", object: "model" }] })
    }
    if (url.pathname !== "/v1/chat/completions" || request.method !== "POST") {
      return new Response("not found", { status: 404 })
    }
    const body = await request.json()
    requests.push(body)
    return openAiTextResponse({
      stream: body.stream === true,
      id: "chatcmpl-e2e-nudge",
      content: "ok",
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })
  },
})

const config = {
  compaction: { auto: false, keep: { tokens: 1_000 } },
  plugins: [{ package: repo }],
  provider: {
    fake: {
      name: "Fake E2E",
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: `http://127.0.0.1:${fake.port}/v1`, apiKey: "test" },
      models: {
        fake: {
          name: "Fake",
          limit: { context: 1_000_000, output: 2_000 },
          capabilities: { tools: true, input: ["text"], output: ["text"] },
        },
      },
    },
  },
}

const { url, apiJson, getLogs, cleanup } = await startIsolatedOpencodeServer({
  dirs,
  config,
  cwd: repo,
  fakeServer: fake,
})

/** 输入：sessionID + 文本；输出：无；预期：发 prompt 并等 idle。 */
async function promptSession(id, text) {
  await apiJson("POST", `/api/session/${id}/prompt`, { text })
  await apiJson("POST", `/api/experimental/session/${id}/wait`)
}

/** 输入：sessionID；输出：插件 state。 */
const stateFor = (id) => readPluginKv(dirs.dbPath, "compressed-context", `compression:state:${id}`)

/** 输入：设置覆盖；输出：无；预期：写插件自己的 JSONC 配置，模拟 TUI 保存。 */
async function writeSettings(overrides) {
  const settings = {
    lang: "auto",
    contextLimit: 1_000_000,
    triggerPercent: 95,
    summaryBlockPercent: 20,
    summaryTotalPercent: 10,
    summaryFormat: "markdown",
    autoCompress: true,
    enableCompressTool: true,
    enableSearchContextTool: true,
    nudgeGrowthTokens: 1_000,
    ...overrides,
  }
  await writeFile(join(dirs.configDir, "compressed-context.json"), `${JSON.stringify(settings, null, 2)}\n`, "utf8")
  // 服务端设置缓存 1 秒；等它过期再发 prompt，否则会读到上一次的设置。
  await Bun.sleep(1_100)
}

/** 输入：请求体；输出：尾部 context-reminder 文本，没有则 undefined。 */
function nudgeOf(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const last = messages.at(-1)
  const text = textOf(last)
  return last?.role === "user" && text.includes("[context-reminder]") ? text : undefined
}

try {
  console.log("isolated server:", url)
  await writeSettings({})

  const created = await apiJson("POST", "/api/session", {
    title: "e2e-nudge",
    model: { providerID: "fake", id: "fake" },
  })
  const sessionID = created.id ?? created.sessionID
  assert.ok(sessionID, "session id missing")

  await promptSession(sessionID, longText)
  const before = requests.length
  await promptSession(sessionID, `${longText}\nsecond turn`)
  const secondTurn = requests.slice(before)
  const nudged = secondTurn.filter((body) => nudgeOf(body) !== undefined)
  assert.ok(nudged.length > 0, "second turn must carry a context-reminder")
  const reminder = nudgeOf(nudged[0])
  assert.ok(
    reminder?.includes("If the current task is settled, call `compress`"),
    "reminder must give a checkable compression criterion",
  )
  console.log("nudge:", reminder)

  const systemBefore = requests[0]?.messages?.[0]?.content
  const systemAfter = nudged[0]?.messages?.[0]?.content
  assert.deepEqual(systemAfter, systemBefore, "system prompt must not be rewritten")

  const afterNudge = requests.length
  await promptSession(sessionID, "continue")
  const thirdTurn = requests.slice(afterNudge)
  assert.ok(thirdTurn.length > 0, "third turn must reach the provider")
  assert.ok(thirdTurn.every((body) => nudgeOf(body) === undefined), "short third turn must not repeat the reminder")

  const state = stateFor(sessionID)
  assert.equal(state?.nudgeCount, 1, "nudge count should be one")
  assert.ok(typeof state?.nudgeBaselineTokens === "number", "baseline should be stored")

  // 提醒除了追加到请求尾部，还要作为 synthetic 消息落进会话，TUI 才能在消息流里看到。
  const messages = await apiJson("GET", `/api/session/${sessionID}/message?limit=50`)
  const synthetic = (Array.isArray(messages) ? messages : []).filter(
    (item) => item.type === "synthetic" && String(item.description ?? "").includes("context-reminder"),
  )
  assert.ok(synthetic.length > 0, "nudge must also land as a synthetic message")
  console.log("synthetic notice:", synthetic[0]?.description)
  console.log("case passed: nudge appended once at request tail, then reset")

  // 第二次跨阈值：基线已重置，再长大一次必须再提醒，且计数累加。
  const beforeSecond = requests.length
  await promptSession(sessionID, longText)
  const secondBatch = requests.slice(beforeSecond)
  const nudgedAgain = secondBatch.filter((body) => nudgeOf(body) !== undefined)
  assert.ok(nudgedAgain.length > 0, "second threshold crossing must nudge again")
  assert.equal(stateFor(sessionID)?.nudgeCount, 2, "nudge count should accumulate")
  console.log("case passed: second threshold crossing nudges again")

  // 关闭 compress 工具后，即使提醒设置仍然打开，也不能发提醒。
  await writeSettings({ enableCompressTool: false })
  const countBeforeDisabled = stateFor(sessionID)?.nudgeCount ?? 0
  const beforeDisabled = requests.length
  await promptSession(sessionID, longText)
  const disabledBatch = requests.slice(beforeDisabled)
  assert.ok(disabledBatch.length > 0, "disabled tool turn must reach the provider")
  assert.ok(
    disabledBatch.every((body) => nudgeOf(body) === undefined),
    "disabled compress tool must not nudge",
  )
  assert.equal(
    stateFor(sessionID)?.nudgeCount ?? 0,
    countBeforeDisabled,
    "disabled tool must not increment nudge count",
  )
  console.log("case passed: disabled compress tool skips the reminder")

  // 重新打开后提醒恢复；禁用期间没有更新基线，所以这次增长应立刻跨过阈值。
  await writeSettings({})
  const beforeEnabled = requests.length
  await promptSession(sessionID, longText)
  const enabledBatch = requests.slice(beforeEnabled)
  assert.ok(
    enabledBatch.some((body) => nudgeOf(body) !== undefined),
    "re-enabled compress tool must nudge again",
  )
  console.log("case passed: re-enabled compress tool restores the reminder")
} finally {
  const { stderr } = getLogs()
  if (stderr.trim()) {
    const interesting = stderr
      .split(/\r?\n/)
      .filter((line) => /nudge|context-reminder|loading plugin/i.test(line) && !/spawning process/.test(line))
      .slice(-20)
    if (interesting.length > 0) console.error("server nudge logs:\n" + interesting.join("\n"))
  }
  await cleanup()
}
