import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { handleCompactionEvent } from "../src/compression/events/compaction.ts"
import { consumeCompactionFailureRecorded, markCompactionFailureRecorded } from "../src/compression/inflight.ts"
import { markdownGoal, toMarkdownSummary } from "../src/compression/markdown.ts"
import { clearConfigCache, saveSettings } from "../src/compression/settings.ts"
import { saveState } from "../src/compression/state.ts"
import { openTranscriptSearchDb } from "../src/compression/transcript-db.ts"
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts"
import { createMemoryStorage } from "./helpers.ts"

describe("round-14 regressions (compressed-context)", () => {
  it("CC-A-3: early-return nothing-to-compact failure consumes recorded flag", async () => {
    const storage = createMemoryStorage()
    const sessionID = "s-r14-flag"
    await saveState(storage, sessionID, { blocks: [], attempts: 0 })
    markCompactionFailureRecorded(sessionID)
    const ctx = {
      storage,
      session: { context: () => Promise.resolve([]) },
    } as never

    await handleCompactionEvent(ctx, "failed", sessionID, "nothing to compact")
    expect(consumeCompactionFailureRecorded(sessionID)).toBe(false)
  })

  it("CC-A-2: cleanMarkdown preserves non-markdown fences and inner closing fences", () => {
    expect(toMarkdownSummary("```typescript\nconst x = 1\n```").text).toBe("```typescript\nconst x = 1\n```")
    expect(toMarkdownSummary("```mdformat is a tool\n\nBody").text).toBe("```mdformat is a tool\n\nBody")
    expect(toMarkdownSummary("```markdown\n# Title\nBody\n\n```ts\ncode\n```").text).toBe(
      "```markdown\n# Title\nBody\n\n```ts\ncode\n```",
    )
  })

  it("CC-A-4: markdownGoal strips heading markers for indented heading-only input", () => {
    expect(markdownGoal("  # My Heading")).toBe("My Heading")
  })

  it("CC-B-1: transcript-db falls back to token FTS for punctuated CJK queries", async () => {
    const db = await openTranscriptSearchDb(":memory:")
    try {
      db.saveBlock("s1", { id: "b1", fromId: "m0", toId: "m2" }, [
        { id: "m0", role: "assistant", content: [{ type: "text", text: "查看缓存，命中率很高" }] },
        { id: "m1", role: "assistant", content: [{ type: "text", text: "我们修复了内存泄漏问题，并检查了错误: 超时。" }] },
        { id: "m2", role: "assistant", content: [{ type: "text", text: "Pure C code example here" }] },
      ])
      expect(db.search("s1", "缓存。").map((hit) => hit.blockID)).toEqual(["b1"])
      expect(db.countSearch("s1", "缓存。")).toBe(1)
      expect(db.search("s1", "错误：超时").map((hit) => hit.blockID)).toEqual(["b1"])
      expect(db.countSearch("s1", "错误：超时")).toBe(1)
      expect(db.search("s1", "C++")).toEqual([])
      expect(db.countSearch("s1", "C++")).toBe(0)
    } finally {
      db.close()
    }
  })

  it("CC-C-1: project-level saveSettings does not wipe global models override implicitly pruned by base", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-r14-global-keep-"))
    const globalPath = join(dir, "global.json")
    const projectPath = join(dir, "project.json")
    writeFileSync(
      globalPath,
      JSON.stringify({
        triggerPercent: 80,
        models: {
          "anthropic/claude-sonnet": { triggerPercent: 75 },
        },
      }),
      "utf8",
    )
    writeFileSync(projectPath, JSON.stringify({ triggerPercent: 80 }), "utf8")
    clearConfigCache()
    const ctx = { location: { directory: dir } } as never

    try {
      await saveSettings(
        ctx,
        {
          ...DEFAULT_SETTINGS,
          triggerPercent: 75,
          models: {
            "anthropic/claude-sonnet": { triggerPercent: 75 },
          },
        },
        [globalPath, projectPath],
      )
      const globalAfter = JSON.parse(readFileSync(globalPath, "utf8")) as {
        readonly models?: Record<string, unknown>
      }
      expect(globalAfter.models?.["anthropic/claude-sonnet"]).toEqual({ triggerPercent: 75 })
    } finally {
      clearConfigCache()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
