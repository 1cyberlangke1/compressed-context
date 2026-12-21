#!/usr/bin/env bun
/**
 * 输入：无（需要本机真实 opencode 2.x 与 bun）。
 * 输出：在隔离的临时 HOME/DB/config 里启动真实 `opencode --standalone`，基于 @xterm/headless 2D 虚拟屏验证：
 *       纯键盘 `/compressed-context` 打开设置中心 -> Tab 切换三大分页（压缩 / 摘要 / 面板与缓存）-> ↓/↑ 切行 -> Esc 干净关闭。
 * 预期：证明 compressed-context TUI 插件真实加载、全纯键盘导航可用、Esc 后弹窗彻底从 2D 屏幕消失。
 *
 * 用法：bun scripts/e2e-tui.mjs
 */

import { createLocaleMatcher, startRealOpencodeTui } from "./lib/real-tui-e2e.mjs"

const { shows } = createLocaleMatcher()

const session = await startRealOpencodeTui({
  cols: 120,
  rows: 40,
  tempPrefix: "opencode-e2e-cc-tui-",
})

try {
  // 1. 纯键盘触发 `/compressed-context` 打开设置中心
  await session.runSlashCommand("/compressed-context", {
    waitDescription: (text) => shows(text, (copy) => copy.command.description),
    timeoutMs: 12_000,
  })

  await session.waitForScreen(
    ({ text }) =>
      shows(text, (copy) => copy.settings.title) &&
      shows(text, (copy) => copy.settings.threshold),
    12_000,
    "/compressed-context settings modal open",
  )

  // 2. 纯键盘 Tab 切到「摘要」分页
  await session.sendKey("tab", 1, 150)
  await session.waitForScreen(
    ({ text }) => shows(text, (copy) => copy.settings.summaryLanguage),
    8_000,
    "Tab switches to summary settings tab",
  )

  // 3. 纯键盘 Tab 切到「面板与缓存」分页，再按 ↓/↑ 移动光标
  await session.sendKey("tab", 1, 150)
  await session.waitForScreen(
    ({ text }) => shows(text, (copy) => copy.settings.showCacheChart),
    8_000,
    "Tab switches to panel/cache settings tab",
  )
  await session.sendKey("down", 2, 100)
  await session.sendKey("up", 1, 100)

  // 4. 纯键盘 Tab 循环回到「压缩」分页，Space 切换「自动压缩」开关再切回，验证原地生效不关窗
  await session.sendKey("tab", 1, 150)
  await session.waitForScreen(
    ({ text }) =>
      shows(text, (copy) => copy.settings.autoCompress) &&
      shows(text, (copy) => copy.settings.threshold),
    8_000,
    "Tab wraps back to compression settings tab",
  )
  await session.sendKey("space", 1, 180)
  await session.waitForScreen(
    ({ text }) => text.includes("[○]"),
    8_000,
    "Space toggles autoCompress off in place",
  )
  await session.sendKey("space", 1, 180)

  // 5. 纯键盘 Esc 干净关闭弹窗，验证 2D 屏幕不再显示设置标题
  await session.sendKey("esc", 1, 200)
  await session.waitForScreen(
    ({ text }) => !shows(text, (copy) => copy.settings.title),
    8_000,
    "Esc cleanly closes /compressed-context settings modal",
  )

  // 6. 纯键盘触发 `/cache-drops`，验证在首页无会话时弹出本地化提示（证明命令已注册）
  await session.runSlashCommand("/cache-drops", {
    waitDescription: (text) => shows(text, (copy) => copy.drops.command.description),
    timeoutMs: 12_000,
  })
  await session.waitForScreen(
    ({ text }) => shows(text, (copy) => copy.drops.noSession),
    8_000,
    "/cache-drops shows noSession toast outside a session",
  )

  console.log("case passed: real OpenCode /compressed-context + /cache-drops pure-keyboard E2E (open, tabs, nav, toggle, Esc close, drops guard)")
} finally {
  await session.cleanup()
}
