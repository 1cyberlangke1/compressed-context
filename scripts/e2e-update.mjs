#!/usr/bin/env bun
/**
 * 输入：本机 opencode 2.x + bun。
 * 输出：在隔离 HOME/DB/config/PATH 里启动真实 TUI，用本地假 registry 驱动更新检查。
 * 预期：中文成功场景先确认再原地展示进度并执行固定命令；英文失败场景直接展示失败提示。
 *       假 opencode 只记录参数，不会真的安装或修改本机插件。
 *
 * 用法：bun scripts/e2e-update.mjs
 */

import { strict as assert } from "node:assert"
import { chmod, readFile, writeFile } from "node:fs/promises"
import { delimiter, join } from "node:path"

import { resolveMessages } from "../src/i18n/index.ts"
import { PLUGIN_VERSION } from "../src/shared/version.ts"
import { hasText, startRealOpencodeTui } from "./lib/real-tui-e2e.mjs"

const realOpencode =
  process.env["OPENCODE_BIN"] ??
  Bun.which(process.platform === "win32" ? "opencode.cmd" : "opencode")
if (realOpencode === null || realOpencode === undefined) {
  throw new Error("opencode executable not found")
}

let registryVersion = "9.9.9"
let registryStatus = 200
const registryRequests = []
const registry = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const url = new URL(request.url)
    registryRequests.push(url.pathname)
    if (registryStatus !== 200) return new Response("registry unavailable", { status: registryStatus })
    if (url.pathname === "/compressed-context/latest") return Response.json({ version: registryVersion })
    return new Response("not found", { status: 404 })
  },
})

/** 输入：临时目录；输出：命令目录与日志路径。预期：只记录固定命令参数。 */
async function createFakeOpencode(root) {
  const logPath = join(root, "update-command.log")
  const runnerPath = join(root, "fake-update.mjs")
  const path = join(root, process.platform === "win32" ? "opencode.cmd" : "opencode")
  await writeFile(
    runnerPath,
    [
      'import { appendFileSync, existsSync } from "node:fs"',
      'const log = process.env["UPDATE_COMMAND_LOG"]',
      'const release = process.env["UPDATE_RELEASE_FILE"]',
      "if (!log || !release) process.exit(1)",
      'await Bun.write(log, `${process.argv.slice(2).join(" ")}\\nrelease=${release}\\n`)',
      'process.stdout.write("Downloading package...\\n")',
      "while (!existsSync(release)) await Bun.sleep(50)",
      'appendFileSync(log, "released\\n")',
      'process.stdout.write("Updated package\\n")',
      "",
    ].join("\n"),
    "utf8",
  )
  const content =
    process.platform === "win32"
      ? '@echo off\r\nbun "%FAKE_UPDATE_SCRIPT%" %*\r\n'
      : '#!/bin/sh\nexec bun "$FAKE_UPDATE_SCRIPT" "$@"\n'
  await writeFile(path, content, "utf8")
  if (process.platform !== "win32") await chmod(path, 0o755)
  return { commandDir: root, logPath, runnerPath }
}

/**
 * 输入：语言、registry 响应、是否期待立即更新。
 * 输出：无。
 * 预期：通过真实 TUI 完成检查；成功场景选择立即更新并断言假命令日志。
 */
async function runScenario({ locale, version, status, updateAvailable }) {
  const copy = resolveMessages(locale)
  registryVersion = version
  registryStatus = status

  let fake
  let releasePath = ""
  const session = await startRealOpencodeTui({
    bin: realOpencode,
    tempPrefix: `opencode-e2e-update-${locale}-`,
    readyPredicate: ({ text }) => !text.includes("Finishing startup") && /Ask anything|ctrl\+p commands/.test(text),
    readyDelayMs: 0,
    async setupWorkspace({ root, configDir }) {
      await writeFile(join(configDir, "compressed-context.json"), `${JSON.stringify({ locale }, null, 2)}\n`, "utf8")
      fake = await createFakeOpencode(root)
      releasePath = join(root, "release-update")
      return {
        // Windows 的 cmd 会先查当前目录；把 TUI 跑在沙箱根目录即可稳定命中假命令。
        workspaceDir: root,
        extraEnv: {
          COMPRESSED_CONTEXT_REGISTRY_URL: `http://127.0.0.1:${registry.port}`,
          FAKE_UPDATE_SCRIPT: fake.runnerPath,
          UPDATE_RELEASE_FILE: releasePath,
          UPDATE_COMMAND_LOG: fake.logPath,
          PATH: `${fake.commandDir}${delimiter}${process.env.PATH ?? ""}`,
        },
        async beforeCleanup() {
          await writeFile(releasePath, "", "utf8")
        },
      }
    },
  })

  try {
    await session.runSlashCommand("/compressed-context", {
      waitDescription: (text) => hasText(text, copy.command.description),
      timeoutMs: 20_000,
    })
    await session.waitForScreen(
      ({ text }) =>
        hasText(text, copy.settings.title) &&
        (hasText(text, `v${PLUGIN_VERSION}`) || hasText(text, "v9.9.9")),
      25_000,
      "settings menu rendered",
    )
    // 单窗设置面板通过顶栏版本徽章展示更新状态；按快捷键 u 触发检查/更新。
    const expectedBadge = updateAvailable ? "↑ v9.9.9" : `v${PLUGIN_VERSION} !`
    try {
      await session.waitForScreen(({ text }) => hasText(text, expectedBadge), 8_000, "version badge")
    } catch {
      // 徽章未及时刷新时仍继续按 u 触发实时检查
    }
    session.sendRaw("u")

    if (updateAvailable) {
      await session.waitForScreen(
        ({ text }) => hasText(text, copy.update.confirm(PLUGIN_VERSION, "9.9.9")),
        12_000,
        "update confirmation dialog",
      )
      // 统一确认框默认焦点在「取消」以防误触；先按左方向键并等确认按钮实际获得高亮底色后再回车，避免魔法 sleep。
      const buttonLabel = `[ ${copy.update.updateNow} ]`
      const buttonFocused = () => {
        const buffer = session.term.buffer.active
        for (let row = 0; row < session.term.rows; row += 1) {
          const line = buffer.getLine(row)
          if (line === undefined) continue
          const text = line.translateToString(true)
          const col = text.indexOf(buttonLabel)
          if (col < 0) continue
          const cell = line.getCell(col)
          if (cell === undefined) continue
          // 选中态底色会从纯黑/默认底色提亮为 raised.high（非默认且非纯黑）。
          if (!cell.isBgDefault() && cell.getBgColor() !== 0) return true
        }
        return false
      }
      session.sendRaw("\u001b[D")
      await session.waitForScreen(() => buttonFocused(), 4_000, "confirm button focus after left arrow")
      session.sendRaw("\r")
      await session.waitForScreen(({ text }) => hasText(text, "Downloading package..."), 8_000, "update progress in TUI")
      await writeFile(releasePath, "", "utf8")
      await session.waitForScreen(({ text }) => hasText(text, copy.update.succeeded), 8_000, "update completion in TUI")
      await session.waitForScreen(
        async () => {
          try {
            return (await readFile(fake.logPath, "utf8")).trim().length > 0
          } catch {
            return false
          }
        },
        8_000,
        "fake opencode command log written",
      )
      const commandLine = (await readFile(fake.logPath, "utf8")).trim()
      assert.match(commandLine, /plugin update compressed-context/)
      console.log("update command:", commandLine)
    } else {
      await session.waitForScreen(({ text }) => hasText(text, copy.update.failed), 12_000, "failed update check alert")
    }

    assert.deepEqual(registryRequests.at(-1), "/compressed-context/latest")
    console.log(`case passed: ${locale} update ${updateAvailable ? "available" : "failure"}`)
  } finally {
    await session.cleanup()
  }
}

try {
  await runScenario({ locale: "zh", version: "9.9.9", status: 200, updateAvailable: true })
  await runScenario({ locale: "en", version: "", status: 503, updateAvailable: false })
} finally {
  registry.stop(true)
}
