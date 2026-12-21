#!/usr/bin/env bun
/**
 * 验证外部进程/编辑器修改配置文件时，OpenCode 服务端能实时感知并自动更新设置。
 * 用法：bun scripts/e2e-settings-sync.mjs
 */

import { strict as assert } from "node:assert"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

import {
  createIsolatedEnv,
  openAiJsonResponse,
  startIsolatedOpencodeServer,
} from "./lib/real-server-e2e.mjs"

const repo = process.cwd()
const dirs = await createIsolatedEnv("opencode-e2e-sync-")

const fake = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) => {
    const url = new URL(request.url)
    if (url.pathname === "/v1/models") {
      return Response.json({ object: "list", data: [{ id: "fake", object: "model" }] })
    }
    return openAiJsonResponse({ id: "chatcmpl-sync" })
  },
})

const config = {
  compaction: { auto: false },
  plugins: [{ package: repo }],
  provider: {
    fake: {
      name: "Fake",
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: `http://127.0.0.1:${fake.port}/v1`, apiKey: "test" },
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
await writeFile(join(dirs.configDir, "opencode.json"), JSON.stringify(config, null, 2), "utf8")

const globalConfigFile = join(dirs.configDir, "compressed-context.json")
await writeFile(
  globalConfigFile,
  JSON.stringify({ triggerPercent: 80, nudgeGrowthTokens: 50000 }, null, 2),
  "utf8",
)

const srv = await startIsolatedOpencodeServer({ dirs, config, fakeServer: fake })
try {
  console.log("isolated server online:", srv.url)
  await srv.waitForRpc("compressed-context", "settingsGet")

  const initial = await srv.rpc("compressed-context", "settingsGet")
  assert.equal(initial.triggerPercent, 80, "initial triggerPercent should be 80")
  assert.equal(initial.nudgeGrowthTokens, 50000, "initial nudgeGrowthTokens should be 50000")
  console.log("case 1 passed: initial settings loaded")

  const waitForSettings = async (predicate, label, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs
    let latest
    while (Date.now() < deadline) {
      latest = await srv.rpc("compressed-context", "settingsGet")
      if (predicate(latest)) return latest
      await Bun.sleep(50)
    }
    throw new Error(`timed out waiting for ${label}: ${JSON.stringify(latest)}`)
  }

  await writeFile(
    globalConfigFile,
    JSON.stringify({ triggerPercent: 65, nudgeGrowthTokens: 35000 }, null, 2),
    "utf8",
  )
  const afterGlobalChange = await waitForSettings(
    (s) => s.triggerPercent === 65 && s.nudgeGrowthTokens === 35000,
    "global config sync",
  )
  assert.equal(afterGlobalChange.triggerPercent, 65, "external write to global config must update triggerPercent to 65")
  assert.equal(afterGlobalChange.nudgeGrowthTokens, 35000, "external write to global config must update nudgeGrowthTokens to 35000")
  console.log("case 2 passed: external global config modification synced")

  const projectOpencodeDir = join(dirs.projectDir, ".opencode")
  await mkdir(projectOpencodeDir, { recursive: true })
  await writeFile(
    join(projectOpencodeDir, "compressed-context.json"),
    JSON.stringify({ triggerPercent: 92 }, null, 2),
    "utf8",
  )
  const afterProjectChange = await waitForSettings(
    (s) => s.triggerPercent === 92,
    "project config sync",
  )
  assert.equal(afterProjectChange.triggerPercent, 92, "project config must override global and sync to 92")
  assert.equal(afterProjectChange.nudgeGrowthTokens, 35000, "unspecified fields in project config must inherit global")
  console.log("case 3 passed: project layer config creation synced and merged")

  const setResult = await srv.rpc("compressed-context", "settingsSet", {
    ...afterProjectChange,
    triggerPercent: 77,
  })
  assert.equal(setResult.ok, true, "settingsSet should succeed")

  const afterSet = await srv.rpc("compressed-context", "settingsGet")
  assert.equal(afterSet.triggerPercent, 77, "settingsSet must be immediately visible")
  console.log("case 4 passed: internal settingsSet works seamlessly with watcher")
  console.log("all settings sync e2e cases passed successfully!")
} finally {
  await srv.cleanup()
}
