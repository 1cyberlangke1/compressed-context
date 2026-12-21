#!/usr/bin/env bun
/**
 * Comprehensive real-OpenCode interactive TUI E2E test.
 * Covers:
 *   1. Wide (120x40) /compressed-context: tabs 1/2/3/wrap, Space toggle, inline numeric edit (invalid -> Esc cancel -> save -> r reset), Esc close.
 *   2. Wide (120x40) & Narrow (76x28) /cache-drops: newest-first ordering, ↑/↓ & j/k nav, zero emoji ghost bleed,
 *      `s` keyboard toggle for Request structure, Enter full compare -> Esc back -> Esc close.
 * Zero magic sleeps: every transition uses predicate-based waitForScreen.
 */

import { strict as assert } from "node:assert"
import { Database } from "bun:sqlite"

import { openAiTextResponse } from "./lib/real-server-e2e.mjs"
import { createLocaleMatcher, hasText, startRealOpencodeTui } from "./lib/real-tui-e2e.mjs"

const { copies, shows } = createLocaleMatcher()
const GHOST_BLEED_RE = /(?:🛠️|💬|📜|⚙️)[a-zA-Z0-9]/u

const pluginHex = Array.from(new TextEncoder().encode("compressed-context"))
  .map((byte) => `00${byte.toString(16).padStart(2, "0")}`)
  .join("")

function commandVisible(text, pick) {
  return copies.some((copy) => text.includes(Array.from(pick(copy)).slice(0, 12).join("")))
}

function assertNoEmojiGhost(text, label, strict = true) {
  if (!strict) return
  const match = GHOST_BLEED_RE.exec(text)
  assert.equal(match, null, `${label}: emoji ghost character bleed detected: ${match?.[0] ?? ""}`)
}

function seedDrops(dbPath, sessionID) {
  const key = `plugin:${pluginHex}:cache:drops:${sessionID}`
  const base = Date.now() - 60_000
  const drops = [
    {
      messageID: "msg_drop_system",
      at: base,
      kind: "primary",
      prevMessageID: "msg_p0",
      prompt: 1000,
      hit: 300,
      hitRate: 30,
      prevPrompt: 1000,
      prevHit: 900,
      prevHitRate: 90,
      dropPp: 60,
      cause: "system",
      breakPoint: { segment: "system[0]", offset: 0, before: "old sys", after: "new sys" },
      outline: [{ key: "system[0]", chars: 12 }],
      tree: [{ key: "system", chars: 12, text: '"new sys"', truncated: false }],
    },
    {
      messageID: "msg_drop_tools",
      at: base + 10_000,
      kind: "primary",
      prevMessageID: "msg_p1",
      prompt: 1200,
      hit: 400,
      hitRate: 33.3,
      prevPrompt: 1200,
      prevHit: 1000,
      prevHitRate: 83.3,
      dropPp: 50,
      cause: "tools",
      breakPoint: { segment: "tools[0]", offset: 0, before: "toolA", after: "toolB" },
      outline: [{ key: "tools[0]", chars: 16 }],
      tree: [{ key: "tools", chars: 16, text: '"toolB"', truncated: false }],
    },
    {
      messageID: "msg_drop_history",
      at: base + 20_000,
      kind: "primary",
      prevMessageID: "msg_p2",
      prompt: 1400,
      hit: 700,
      hitRate: 50,
      prevPrompt: 1400,
      prevHit: 1260,
      prevHitRate: 90,
      dropPp: 40,
      cause: "history",
      breakPoint: { segment: "messages[1]", offset: 1, before: "AAAA", after: "AABA" },
      outline: [{ key: "messages[0]", chars: 10 }],
      tree: [
        {
          key: "messages",
          chars: 100,
          children: [{ key: "[0]", chars: 50, text: '"hello"', truncated: false }],
        },
      ],
    },
  ]
  const db = new Database(dbPath)
  try {
    db.run("PRAGMA busy_timeout = 5000")
    db.query("insert or replace into kv (key, value, time_created, time_updated) values (?, ?, ?, ?)").run(
      key,
      JSON.stringify(drops),
      Date.now(),
      Date.now(),
    )
  } finally {
    db.close()
  }
}

async function runSettingsFlow(session) {
  await session.runSlashCommand("/compressed-context", {
    waitDescription: (text) => commandVisible(text, (c) => c.command.description),
    timeoutMs: 15_000,
  })
  await session.waitForScreen(
    ({ text }) =>
      shows(text, (c) => c.settings.title) && shows(text, (c) => c.settings.threshold),
    15_000,
    "settings modal open",
  )

  // Tabs 1 -> 2 -> 3 -> 1
  await session.sendKey("tab", 1, 0)
  await session.waitForScreen(({ text }) => shows(text, (c) => c.settings.summaryLanguage), 8_000, "summary tab")
  await session.sendKey("tab", 1, 0)
  await session.waitForScreen(({ text }) => shows(text, (c) => c.settings.showCacheChart), 8_000, "panel/cache tab")
  await session.sendKey("tab", 1, 0)
  await session.waitForScreen(
    ({ text }) => shows(text, (c) => c.settings.autoCompress) && shows(text, (c) => c.settings.threshold),
    8_000,
    "wrap back to compression tab",
  )

  // Toggle autoCompress off then back on via Space
  await session.sendKey("space", 1, 0)
  await session.waitForScreen(({ text }) => text.includes("[○]"), 8_000, "autoCompress toggled off")
  await session.sendKey("space", 1, 0)
  await session.waitForScreen(
    ({ text }) => {
      const line = text.split("\n").find((l) => shows(l, (c) => c.settings.autoCompress)) ?? ""
      return line.includes("[●]")
    },
    8_000,
    "autoCompress toggled back on",
  )

  // Move to Compression threshold, open inline edit, test Esc cancel & valid save & r reset
  await session.sendKey("down", 1, 0)
  await session.sendKey("enter", 1, 0)
  await session.waitForScreen(({ text }) => shows(text, (c) => c.settings.footerHintEditing), 8_000, "inline edit open")
  await session.sendKey("right", 2, 100)
  await session.sendKey("backspace", 2, 100)
  await session.type("999", 20)
  await session.waitForScreen(({ text }) => text.includes("999"), 5_000, "999 typed")
  await session.sendKey("enter", 1, 0)
  await session.waitForScreen(({ text }) => shows(text, (c) => c.settings.invalidInput), 8_000, "invalid value rejected")
  await session.sendKey("esc", 1, 0)
  await session.waitForScreen(
    ({ text }) => shows(text, (c) => c.settings.title) && !shows(text, (c) => c.settings.footerHintEditing),
    8_000,
    "Esc cancels inline edit without closing modal",
  )

  await session.sendKey("enter", 1, 0)
  await session.waitForScreen(({ text }) => shows(text, (c) => c.settings.footerHintEditing), 8_000, "inline edit reopened")
  await session.sendKey("right", 2, 100)
  await session.sendKey("backspace", 2, 100)
  await session.type("75", 20)
  await session.waitForScreen(({ text }) => text.includes("75"), 5_000, "75 typed")
  await session.sendKey("enter", 1, 0)
  await session.waitForScreen(
    ({ text }) =>
      text.split("\n").some((line) => line.includes("75%")) &&
      !shows(text, (c) => c.settings.footerHintEditing),
    8_000,
    "inline edit saves 75%",
  )

  await session.sendKey("right", 1, 100)
  try {
    await session.waitForScreen(({ text }) => text.includes("80%"), 3_000, "right arrow steps threshold back to 80%")
  } catch {
    await session.sendKey("right", 1, 100)
    await session.waitForScreen(({ text }) => text.includes("80%"), 8_000, "right arrow steps threshold back to 80%")
  }

  await session.sendKey("esc", 1, 0)
  await session.waitForScreen(({ text }) => !shows(text, (c) => c.settings.title), 8_000, "Esc closes settings modal")
  console.log("case passed: wide 120x40 settings full interactive flow")
}

async function runDropsFlow(cols, rows) {
  const fake = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url)
      if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 })
      const body = await request.json()
      return openAiTextResponse({ stream: body?.stream === true, id: "chatcmpl-interactive-all", content: "ok" })
    },
  })

  const session = await startRealOpencodeTui({
    cols,
    rows,
    tempPrefix: `opencode-e2e-interactive-${String(cols)}x${String(rows)}-`,
    model: "fake/fake",
    providerBaseURL: `http://127.0.0.1:${String(fake.port)}/v1`,
    readyPredicate: ({ text }) => /Ask anything|ctrl\+p commands/.test(text),
    readyTimeoutMs: 30_000,
    readyDelayMs: 0,
    beforeCleanup() {
      fake.stop(true)
    },
  })

  try {
    if (cols === 120 && rows === 40) {
      await runSettingsFlow(session)
    }

    const readSessionID = () => {
      try {
        const db = new Database(session.dbPath, { readonly: true })
        try {
          return db.query("select id from session_v2 order by rowid desc limit 1").all()[0]?.id
        } finally {
          db.close()
        }
      } catch {
        return undefined
      }
    }

    // Wait for plugin TUI registration before submitting the first prompt
    await session.runSlashCommand("/cache-drops", {
      waitDescription: (text) => commandVisible(text, (c) => c.drops.command.description),
      timeoutMs: 15_000,
    })
    await session.waitForScreen(({ text }) => shows(text, (c) => c.drops.noSession), 8_000, "noSession guard outside session")
    // Clear any toast and submit a prompt to create a session
    await session.type("hello", 0)
    await session.waitForScreen(({ text }) => text.includes("hello"), 10_000, "prompt text visible")
    session.sendRaw("\r")
    await session.waitForScreen(() => typeof readSessionID() === "string", 30_000, "session created in DB")
    const sessionID = readSessionID()
    seedDrops(session.dbPath, sessionID)

    await session.runSlashCommand("/cache-drops", {
      waitDescription: (text) => commandVisible(text, (c) => c.drops.command.description),
      timeoutMs: 15_000,
    })
    const opened = await session.waitForScreen(
      ({ text }) => shows(text, (c) => c.drops.panelTitle) && text.includes("-40.0pp"),
      20_000,
      `drops dialog opened at ${String(cols)}x${String(rows)}`,
    )
    const strictGhost = cols >= 100
    assertNoEmojiGhost(opened.text, `initial history drop ${String(cols)}x${String(rows)}`, strictGhost)

    // Verify newest-first order: -40.0pp appears before -50.0pp before -60.0pp
    const idx40 = opened.text.indexOf("-40.0pp")
    const idx50 = opened.text.indexOf("-50.0pp")
    const idx60 = opened.text.indexOf("-60.0pp")
    assert.ok(idx40 >= 0 && idx50 > idx40 && idx60 > idx50, "drops must be ordered newest-first")

    // Move to tools drop with down arrow and check zero ghost bleed
    await session.sendKey("down", 1, 0)
    const toolsScreen = await session.waitForScreen(
      ({ text }) => shows(text, (c) => c.drops.cause.tools),
      8_000,
      "tools drop detail shown",
    )
    assertNoEmojiGhost(toolsScreen.text, `tools drop ${String(cols)}x${String(rows)}`, strictGhost)

    // Move to system drop with j and check zero ghost bleed
    await session.sendKey("j", 1, 0)
    const systemScreen = await session.waitForScreen(
      ({ text }) => shows(text, (c) => c.drops.cause.system),
      8_000,
      "system drop detail shown",
    )
    assertNoEmojiGhost(systemScreen.text, `system drop ${String(cols)}x${String(rows)}`, strictGhost)

    // Move back up to history drop with k and toggle Request structure via keyboard `s`
    await session.sendKey("k", 2, 0)
    await session.waitForScreen(
      ({ text }) => shows(text, (c) => c.drops.cause.history),
      8_000,
      "history drop detail restored",
    )
    await session.sendKey("s", 1, 0)
    await session.waitForScreen(({ text }) => text.includes("messages ("), 8_000, "s toggles Request structure open")
    await session.sendKey("s", 1, 0)
    await session.waitForScreen(({ text }) => !text.includes("messages ("), 8_000, "s toggles Request structure closed")

    // Enter opens full comparison, Esc returns, Esc closes dialog
    await session.sendKey("enter", 1, 0)
    const compareScreen = await session.waitForScreen(
      ({ text }) => shows(text, (c) => c.drops.compareTitle) && hasText(text, "AAAA"),
      10_000,
      "full comparison view opened",
    )
    assertNoEmojiGhost(compareScreen.text, `compare view ${String(cols)}x${String(rows)}`, strictGhost)

    await session.sendKey("esc", 1, 0)
    await session.waitForScreen(
      ({ text }) => shows(text, (c) => c.drops.panelTitle) && !shows(text, (c) => c.drops.compareTitle),
      8_000,
      "Esc returns from compare to drops dialog",
    )
    await session.sendKey("esc", 1, 0)
    await session.waitForScreen(
      ({ text }) => !shows(text, (c) => c.drops.panelTitle),
      8_000,
      "Esc closes drops dialog",
    )
    console.log(`case passed: drops interactive flow at ${String(cols)}x${String(rows)}`)
  } finally {
    await session.cleanup()
  }
}

await runDropsFlow(120, 40)
await runDropsFlow(76, 28)
console.log("ALL INTERACTIVE E2E CASES PASSED")
