#!/usr/bin/env bun
/**
 * 输入：无（需要本机 opencode 2.x 与 bun）。
 * 输出：在隔离的临时 HOME/DB/config 里启动真实 TUI，等待原生压缩弹窗，
 *       回车选择“关闭原生自动压缩”，断言配置文件写入 auto: false。
 * 用法：bun scripts/e2e-native-compaction.mjs
 */

import { strict as assert } from "node:assert"
import { join } from "node:path"

import { createLocaleMatcher, startRealOpencodeTui } from "./lib/real-tui-e2e.mjs"

const { shows } = createLocaleMatcher()

async function waitForFile(predicate, timeoutMs) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return true
    await Bun.sleep(250)
  }
  return false
}

const tui = await startRealOpencodeTui({
  tempPrefix: "opencode-e2e-native-compaction-",
  cols: 120,
  rows: 40,
  configContent: {
    plugins: [process.env.E2E_PLUGIN ?? process.cwd()],
    compaction: { auto: true },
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
  },
})

try {
  await tui.waitForScreen(
    ({ text }) =>
      (shows(text, (copy) => copy.nativeCompaction.title) ||
        shows(text, (copy) => copy.nativeCompaction.disable)) &&
      text.includes("~/.config/opencode/opencode.json"),
    25_000,
    "native compaction prompt",
  )

  const screen = await tui.screenText()
  assert.ok(
    screen.includes("~/.config/opencode/opencode.json"),
    "config path must be visible in the dialog title",
  )

  // 第一个选项就是“关闭原生自动压缩”，回车选中。
  tui.sendRaw("\r")
  const configPath = join(tui.root, ".config", "opencode", "opencode.json")
  const written = await waitForFile(async () => {
    if (!(await Bun.file(configPath).exists())) return false
    const text = await Bun.file(configPath).text()
    return /"auto":\s*false/.test(text)
  }, 10_000)
  if (!written) {
    console.error(await tui.dumpScreen("config write timeout"))
    throw new Error("config was not written with compaction.auto=false")
  }

  const text = await Bun.file(configPath).text()
  assert.match(text, /"auto":\s*false/, "config must disable native auto-compaction")
  assert.ok(!(await Bun.file(`${configPath}.bak`).exists()), "no backup file")
  console.log("case passed: real TUI prompt writes compaction.auto=false")
} finally {
  await tui.cleanup()
}
