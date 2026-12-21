#!/usr/bin/env bun
/**
 * 在隔离的临时 HOME/DB/config 里启动 opencode，用假 provider 驱动一次多 step tool loop，
 * 验证超过 80k 阈值后 session.step.ended 触发自动压缩并生成 b1:T1，且每步 usage 落进 cache history。
 * 用法：bun scripts/e2e-tool-loop.mjs
 */

import { strict as assert } from "node:assert"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Database } from "bun:sqlite"

import {
  createIsolatedEnv,
  openAiJsonResponse,
  openAiSseResponse,
  startIsolatedOpencodeServer,
} from "./lib/real-server-e2e.mjs"

const repo = process.cwd()
const dirs = await createIsolatedEnv("opencode-e2e-tool-loop-")

const LOOP_STEPS = 15
const firstUsage = 6_528
let loopCount = 0

function summaryJson() {
  return JSON.stringify({
    title: "Loop summary",
    goal: "verify auto compression inside tool loop",
    constraints: ["fake provider"],
    decisions: ["compress at threshold"],
    progress: { completed: ["loop"], active: [], blocked: [] },
    open_items: [],
    files: [],
    facts: ["中".repeat(400)],
  })
}

function handle(body) {
  const stream = body?.stream === true
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const lastUser = [...messages].reverse().find((message) => message?.role === "user")
  const lastUserText =
    typeof lastUser?.content === "string"
      ? lastUser.content
      : Array.isArray(lastUser?.content)
        ? lastUser.content.map((part) => part?.text ?? "").join("\n")
        : ""
  const isCheckpoint =
    lastUserText.includes("You are writing a checkpoint") ||
    lastUserText.includes("The checkpoint at the top of the conversation")

  if (isCheckpoint) {
    const content = summaryJson()
    const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    return stream
      ? openAiSseResponse({ id: "chatcmpl-loop", content, usage })
      : openAiJsonResponse({ id: "chatcmpl-loop", content, usage })
  }

  if (loopCount < LOOP_STEPS) {
    loopCount += 1
    const promptTokens = firstUsage + loopCount * 6_000
    const usage = {
      prompt_tokens: promptTokens,
      completion_tokens: 1,
      total_tokens: promptTokens + 1,
      prompt_tokens_details: { cached_tokens: promptTokens - 1 },
    }
    const argsJson = JSON.stringify({ pattern: "**/*.ts" })
    if (stream) {
      const chunk = (delta, finish, chunkUsage) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-loop",
          object: "chat.completion.chunk",
          created: 0,
          model: "fake",
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(chunkUsage === undefined ? {} : { usage: chunkUsage }),
        })}\n\n`
      const sse =
        chunk(
          { role: "assistant", tool_calls: [{ index: 0, id: `call_${loopCount}`, function: { name: "glob", arguments: "" } }] },
          null,
        ) +
        chunk({ tool_calls: [{ index: 0, function: { arguments: argsJson } }] }, null) +
        chunk({}, "tool_calls") +
        chunk({}, "stop", usage) +
        `data: [DONE]\n\n`
      return new Response(sse, { headers: { "content-type": "text/event-stream" }, status: 200 })
    }
    return openAiJsonResponse({
      id: "chatcmpl-loop",
      content: null,
      finishReason: "tool_calls",
      usage,
      toolCalls: [{ id: `call_${loopCount}`, type: "function", function: { name: "glob", arguments: argsJson } }],
    })
  }

  const done = { prompt_tokens: firstUsage, completion_tokens: 1, total_tokens: firstUsage + 1 }
  return stream
    ? openAiSseResponse({ id: "chatcmpl-loop", content: "done", usage: done })
    : openAiJsonResponse({ id: "chatcmpl-loop", content: "done", usage: done })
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
    try {
      return handle(body)
    } catch (error) {
      console.log("provider error", error)
      return new Response(String(error), { status: 500 })
    }
  },
})

const config = {
  compaction: { auto: false },
  plugins: [{ package: repo }],
  provider: {
    fake: {
      name: "Fake Loop",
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

await writeFile(
  join(dirs.configDir, "compressed-context.json"),
  `${JSON.stringify(
    {
      models: { fake: { contextLimit: 100_000 } },
      triggerPercent: 80,
      summaryBlockPercent: 10,
      summaryTotalPercent: 50,
    },
    null,
    2,
  )}\n`,
  "utf8",
)
console.log("seeded settings")

const srv = await startIsolatedOpencodeServer({ dirs, config, fakeServer: fake })
const apiData = async (method, path, body) => {
  const res = await srv.api(method, path, body)
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${res.text}`)
  return res.data?.data ?? res.data
}

const pluginHex = Array.from("compressed-context")
  .map((char) => (char.codePointAt(0) ?? 0).toString(16).padStart(4, "0"))
  .join("")
const dbPath = join(dirs.root, "opencode.db")

try {
  console.log("isolated server:", srv.port)
  const created = await apiData("POST", "/api/session", {
    title: "e2e-tool-loop",
    model: { providerID: "fake", id: "fake" },
  })
  const sessionID = created.id ?? created.sessionID
  assert.ok(sessionID, "session id missing")

  await apiData("POST", `/api/session/${sessionID}/prompt`, { text: `run the loop ${LOOP_STEPS} times` })
  await apiData("POST", `/api/experimental/session/${sessionID}/wait`)

  const readKV = (suffix) => {
    const db = new Database(dbPath, { readonly: true })
    try {
      const row = db.query("select value from kv where key = ?").get(`plugin:${pluginHex}:${suffix}`)
      return typeof row?.value === "string" ? JSON.parse(row.value) : undefined
    } finally {
      db.close()
    }
  }

  const state = readKV(`compression:state:${sessionID}`)
  const samples = readKV(`cache:samples:${sessionID}`)

  assert.equal(loopCount, LOOP_STEPS, `provider must serve ${LOOP_STEPS} loop steps`)
  assert.ok(Array.isArray(state?.blocks) && state.blocks.length > 0, "tool loop must trigger auto compression")
  assert.equal(state.blocks[0]?.tier, 1, "first block must be T1")
  assert.ok(
    typeof state.nudgeBaselineTokens === "number" && state.nudgeBaselineTokens > 0,
    "nudge baseline must be re-established after compression",
  )

  assert.ok(Array.isArray(samples) && samples.length > 0, "step usage must be recorded in cache samples")
  const peakSample = [...samples].sort((left, right) => left.input - right.input).at(-1)
  assert.ok(peakSample.input > 80_000, `cache history must reach the loop peak, got ${peakSample.input}`)
  assert.ok(samples.every((sample) => sample.messageID.length > 0), "every sample must carry a messageID")

  console.log("provider loop requests:", loopCount)
  console.log("blocks:", state.blocks.map((block) => `${block.id}:T${block.tier}`).join(" "))
  console.log("nudge baseline:", state.nudgeBaselineTokens)
  console.log("cache samples:", samples.length, "peak input:", peakSample.input)
  console.log("case passed: tool loop auto compression")
} finally {
  await srv.cleanup()
}
