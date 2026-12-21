#!/usr/bin/env bun
/**
 * 输入：无（内置等价 OpenAI 兼容 mock provider，不再依赖本机 LM Studio）。
 * 输出：在隔离 OpenCode 实例里跑三个等价模型用例：
 *   1. 自然触发：上下文累计超过阈值后自动触发 T1。
 *   2. 模型主动触发：模型调用 compress 工具生成 T1。
 *   3. T2→T3 链式合并：压低总预算后连续触发 T2 与 T3 合并。
 * 预期：不读写生产 OpenCode 的 HOME、DB、config、session 或端口。
 *
 * 用法：bun scripts/e2e-local-model.mjs
 */

import { strict as assert } from "node:assert"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"

import {
  createIsolatedEnv,
  openAiTextResponse,
  openAiToolCallResponse,
  readPluginKv,
  startIsolatedOpencodeServer,
} from "./lib/real-server-e2e.mjs"

const repo = process.cwd()
const providerID = "mock-local"
const modelID = "qwen3.6-35b-a3b-mock"
const summaryFormat = process.env.SUMMARY_FORMAT ?? "markdown"

const dirs = await createIsolatedEnv("opencode-e2e-local-mock-")
let toolCallCount = 0

function messageText(message) {
  const content = message?.content
  if (typeof content === "string") return content
  return Array.isArray(content)
    ? content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n")
    : ""
}

function estimatePromptTokens(messages) {
  const totalChars = messages.reduce((sum, message) => sum + messageText(message).length, 0)
  return Math.max(100, Math.ceil(totalChars * 0.45))
}

function formatCheckpoint(format, { title, goal, pad, candidate }) {
  if (format === "babel") {
    const prefix = candidate === undefined ? "" : `c=${candidate.toString()}\n`
    return `${prefix}T=${title}|G=${goal}\nD[reserve]:min(10000,floor(w*0.25))\n${pad}`
  }
  if (format === "json") {
    return JSON.stringify({
      ...(candidate === undefined ? {} : { candidate }),
      title,
      goal,
      constraints: ["不读写生产 OpenCode 数据", "T1/T2/T3 块链保持前缀不变"],
      decisions: ["summaryReserve(window)=min(10000, floor(window*0.25))"],
      progress: { completed: ["完成项目记录输入"], active: [], blocked: [] },
      open_items: [],
      files: [],
      facts: [`SUMMARY_WINDOW_RESERVE=10000；${pad}`],
    })
  }
  return [
    ...(candidate === undefined ? [] : [`candidate: ${candidate.toString()}`]),
    `# ${title}`,
    "## Goal",
    goal,
    "## Constraints",
    "- 不读写生产 OpenCode 数据",
    "## Decisions",
    "- summaryReserve(window)=min(10000, floor(window*0.25))",
    "## Facts",
    `- SUMMARY_WINDOW_RESERVE=10000；${pad}`,
  ].join("\n")
}

function mockToolCall(messages) {
  const allUserText = messages
    .filter((message) => message?.role === "user")
    .map(messageText)
    .join("\n")
  if (
    allUserText.includes("You are writing a checkpoint") ||
    !allUserText.includes("调用 compress 工具") ||
    messages.map(messageText).join("\n").includes("queued compression")
  ) {
    return undefined
  }
  toolCallCount += 1
  if (toolCallCount > 4) return undefined

  const longGoal =
    "验证模型在隔离环境中主动调用 compress 工具生成自包含 T1 检查点，" +
    "确保项目约束、核心决策、缓存采样规则与 T1/T2/T3 前缀不变性被完整保留并安全落盘。".repeat(3)
  const pad = "中".repeat(220)
  const body = formatCheckpoint(summaryFormat, { title: "Mock Local Tool T1", goal: longGoal, pad })
  const args =
    summaryFormat === "json"
      ? body
      : JSON.stringify({ title: "Mock Local Tool T1", [summaryFormat]: body })
  return { name: "compress", arguments: args }
}

function mockText(messages) {
  const lastUser = messageText([...messages].reverse().find((message) => message?.role === "user"))
  const maxMatch = /under (\d+) characters/.exec(lastUser)
  const charLimit = maxMatch ? Number(maxMatch[1]) : 20_000
  const format = lastUser.includes("Babel") || summaryFormat === "babel" ? "babel" : summaryFormat

  if (lastUser.includes("You are writing a checkpoint for the older part")) {
    const pad = "中".repeat(Math.max(200, Math.min(450, charLimit - 800)))
    return formatCheckpoint(format, {
      title: "Mock Local T1",
      goal: "验证本地等价模型 T1 检查点压缩与事实保留。",
      pad,
    })
  }

  if (lastUser.includes("checkpoint at the top of the conversation contains summary blocks")) {
    const maxC = Number(/Decide how many blocks to merge: from 1 to (\d+)/.exec(lastUser)?.[1] ?? 1)
    const targetTier = Number(/becomes tier (\d+)/.exec(lastUser)?.[1] ?? 2)
    // T2 刻意保持略高于 1% 预算（500 token）以逼出后续 T3 合并；T3 收敛到极简索引。
    const bodyChars =
      targetTier === 2
        ? Math.max(250, Math.min(1_200, charLimit - 800))
        : Math.max(80, Math.min(160, charLimit - 400))
    return formatCheckpoint(format, {
      title: `Mock Local T${targetTier.toString()}`,
      goal: `验证等价模型 T${targetTier.toString()} 合并`,
      pad: "中".repeat(bodyChars),
      candidate: maxC,
    })
  }

  return "OK"
}

const fake = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async (request) => {
    const url = new URL(request.url)
    if (url.pathname === "/v1/models") {
      return Response.json({ object: "list", data: [{ id: modelID, object: "model" }] })
    }
    if (url.pathname !== "/v1/chat/completions" || request.method !== "POST") {
      return new Response("not found", { status: 404 })
    }
    const body = await request.json()
    const messages = Array.isArray(body?.messages) ? body.messages : []
    const promptTokens = estimatePromptTokens(messages)
    const usage = { prompt_tokens: promptTokens, completion_tokens: 32, total_tokens: promptTokens + 32 }
    const stream = body.stream === true
    const tool = mockToolCall(messages)
    return tool
      ? openAiToolCallResponse({
          stream,
          id: "chatcmpl-local-mock",
          model: modelID,
          name: tool.name,
          args: tool.arguments,
          callID: `call_local_tool_${toolCallCount.toString()}`,
          usage,
        })
      : openAiTextResponse({
          stream,
          id: "chatcmpl-local-mock",
          model: modelID,
          content: mockText(messages),
          usage,
        })
  },
})

const mockBase = `http://127.0.0.1:${fake.port.toString()}/v1`
console.log("mock local model endpoint:", mockBase, "model:", modelID)

const config = {
  snapshots: false,
  compaction: { auto: false, keep: { tokens: 1_000 } },
  plugins: [{ package: repo }],
  provider: {
    [providerID]: {
      name: "Mock Local Model",
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: mockBase, apiKey: "mock-local" },
      models: {
        [modelID]: {
          name: "Qwen3.6-35B-A3B (Mock)",
          limit: { context: 131_072, output: 8_192 },
          capabilities: { tools: true, input: ["text"], output: ["text"] },
        },
      },
    },
  },
}

const { url, apiJson, cleanup } = await startIsolatedOpencodeServer({
  dirs,
  config,
  cwd: repo,
  fakeServer: fake,
  mirrorStderr: true,
})

const messagesFor = (sessionID) => apiJson("GET", `/api/session/${sessionID}/message?limit=200`)

async function waitForIdle(sessionID, from, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const messages = await messagesFor(sessionID)
    if (messages.slice(from).some((message) => message?.type === "idle")) return
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}: messages=${messages.length.toString()}`)
    }
    await Bun.sleep(200)
  }
}

async function promptSession(sessionID, text) {
  const before = (await messagesFor(sessionID)).length
  await apiJson("POST", `/api/session/${sessionID}/prompt`, { text })
  await waitForIdle(sessionID, before, "prompt idle")
}

async function newSession(title) {
  const created = await apiJson("POST", "/api/session", { title, model: { providerID, id: modelID } })
  const id = created.id ?? created.sessionID
  assert.ok(id, "session id missing")
  return id
}

const stateFor = (sessionID) => readPluginKv(dirs.dbPath, "compressed-context", `compression:state:${sessionID}`)

function describeState(state) {
  return {
    phase: state?.phase,
    blocks: state?.blocks?.map((block) => `${block.id}:T${block.tier.toString()}`) ?? [],
    pending: state?.pending?.id,
    attempts: state?.attempts,
    lastError: state?.lastError,
  }
}

async function waitForState(sessionID, predicate, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const state = stateFor(sessionID)
    if (predicate(state)) return state
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}: ${JSON.stringify(describeState(state))}`)
    }
    await Bun.sleep(200)
  }
}

function projectChunk() {
  const facts = [
    "SUMMARY_WINDOW_RESERVE=10000 导致 8K 窗口不触发自动压缩。",
    "计划改成 summaryReserve(window)=min(10000, floor(window*0.25))。",
    "cache samples 存在 ctx.storage 的 cache:samples:<sessionID>，最多 10 条，按 messageID 去重。",
    "T1/T2/T3 块链保持前缀不变，压缩失败时上下文不动。",
    "本地模型 Qwen3.6-35B-A3B，128K 上下文，8GB VRAM，32GB RAM。",
  ]
  return Array.from({ length: 420 }, (_, index) => `${index.toString()}: ${facts[index % facts.length]}`).join("\n")
}

try {
  console.log("isolated server:", url)

  const settingsPath = join(dirs.configDir, "compressed-context.json")
  const baseSettings = {
    models: {
      [`${providerID}/${modelID}`]: { contextLimit: 50_000 },
    },
    triggerPercent: 60,
    summaryBlockPercent: 20,
    summaryTotalPercent: 10,
    summaryLanguage: "zh",
    summaryFormat,
    autoCompress: true,
    enableCompressTool: true,
    enableSearchContextTool: true,
  }

  async function writeSettings(overrides) {
    await writeFile(settingsPath, `${JSON.stringify({ ...baseSettings, ...overrides }, null, 2)}\n`, "utf8")
    await Bun.sleep(1_100)
  }

  await writeSettings({})
  console.log("seeded settings: contextLimit=50000 trigger=60%")

  async function compactSession(sessionID) {
    const before = stateFor(sessionID)?.blocks?.length ?? 0
    await apiJson("POST", `/api/session/${sessionID}/compact`, {})
    await waitForState(
      sessionID,
      (state) => (state?.blocks?.length ?? 0) > before && state?.pending === undefined,
      "manual compact T1",
    )
  }

  // 用例 1：自然触发。三段各约 10K token，累计超过 30K 触发线。
  const only = process.env.CASE ?? "all"
  if (only === "all" || only === "auto") {
    const autoSession = await newSession("e2e-local-auto")
    console.log("auto session:", autoSession)
    const chunk = projectChunk()
    let autoState
    for (let index = 0; index < 4; index += 1) {
      console.log(`auto prompt ${(index + 1).toString()}/4`)
      await promptSession(autoSession, `第 ${(index + 1).toString()} 段项目记录，请只回复 OK。\n${chunk}`)
      autoState = stateFor(autoSession)
      console.log("auto state:", JSON.stringify(describeState(autoState)))
      if ((autoState?.blocks?.length ?? 0) > 0) break
    }
    autoState = await waitForState(
      autoSession,
      (state) => (state?.blocks?.length ?? 0) > 0 && state?.pending === undefined,
      "natural auto T1",
    )
    assert.equal(autoState.blocks[0]?.tier, 1, "natural trigger must create a T1 block")
    assert.equal(autoState.lastError, undefined, "natural trigger must not leave lastError")
    console.log("case passed: natural auto T1", JSON.stringify(describeState(autoState)))
  }

  // 用例 2：模型主动调用 compress 工具。
  if (only === "all" || only === "tool") {
    await writeSettings({})
    const toolSession = await newSession("e2e-local-tool")
    console.log("tool session:", toolSession)
    const chunk = projectChunk()
    await promptSession(toolSession, `第一段项目记录，请只回复 OK。\n${chunk}`)
    await promptSession(toolSession, `第二段项目记录，请只回复 OK。\n${chunk}`)
    await promptSession(
      toolSession,
      "现在请立即调用 compress 工具，把上面的对话压缩成一个 checkpoint。只调用工具，不要用文字回答。" +
        "goal 至少 200 字，并填写 constraints、decisions、progress、facts；files 没有就留空。",
    )
    const toolState = await waitForState(
      toolSession,
      (state) => (state?.blocks?.length ?? 0) > 0 && state?.pending === undefined,
      "compress tool T1",
    )
    assert.equal(toolState.blocks[0]?.tier, 1, "compress tool must create a T1 block")
    assert.equal(toolState.lastError, undefined, "compress tool must not leave lastError")
    console.log("case passed: compress tool T1", JSON.stringify(describeState(toolState)))
  }

  // 用例 3：等价 T2→T3。前两个 T1 用高预算；第三个 T1 前把总预算压到 1% 且不锁保留区。
  if (only === "all" || only === "t2t3") {
    const session = await newSession("e2e-local-t2t3")
    console.log("t2t3 session:", session)
    const chunk = projectChunk().slice(0, 6_000)
    await writeSettings({ summaryTotalPercent: 50, recentT1Blocks: 0 })

    for (let index = 1; index <= 2; index += 1) {
      await promptSession(session, `第 ${index.toString()} 段项目记录，请只回复 OK。\n${chunk}`)
      await compactSession(session)
      console.log(`t1 ${index.toString()}:`, JSON.stringify(describeState(stateFor(session))))
    }

    await writeSettings({ summaryTotalPercent: 1, recentT1Blocks: 0 })
    await promptSession(session, `第 3 段项目记录，请只回复 OK。\n${chunk}`)
    let state = stateFor(session)
    if ((state?.blocks ?? []).filter((block) => block.tier === 1).length < 3) {
      await compactSession(session)
      state = stateFor(session)
    }
    console.log("after t1 3:", JSON.stringify(describeState(state)))
    assert.ok(
      (state?.blocks ?? []).filter((block) => block.tier === 1).length >= 3,
      "t2t3 needs three T1 blocks",
    )
    assert.ok(
      state?.phase === 2 || (state?.blocks ?? []).some((block) => block.tier >= 2),
      "low total budget must schedule T2",
    )

    if (!(state?.blocks ?? []).some((block) => block.tier === 2)) {
      await promptSession(session, "continue")
      state = await waitForState(
        session,
        (current) => (current?.blocks ?? []).some((block) => block.tier === 2) && current?.pending === undefined,
        "mock T2 merge",
      )
    }
    console.log("after T2:", JSON.stringify(describeState(state)))
    assert.equal(state.lastError, undefined, "T2 must not leave lastError")

    if (!(state?.blocks ?? []).some((block) => block.tier === 3)) {
      await promptSession(session, "continue")
      state = await waitForState(
        session,
        (current) => (current?.blocks ?? []).some((block) => block.tier === 3) && current?.pending === undefined,
        "mock T3 merge",
      )
    }
    console.log("after T3:", JSON.stringify(describeState(state)))
    assert.equal(state.lastError, undefined, "T3 must not leave lastError")
    console.log("case passed: mock T2 and T3 merges")
  }

  console.log("ALL MOCK LOCAL MODEL CASES PASSED")
} finally {
  await cleanup()
}
