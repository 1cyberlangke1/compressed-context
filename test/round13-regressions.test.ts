import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { reconcile } from "../src/compression/events/compaction.ts"
import { toMarkdownSummary } from "../src/compression/markdown.ts"
import { registerSettingsRpc } from "../src/compression/settings-rpc.ts"
import { clearConfigCache, resolvedWindowKey, saveSettings } from "../src/compression/settings.ts"
import { loadState, saveState, type Block, type State } from "../src/compression/state.ts"
import { summarizeChoiceInstruction } from "../src/compression/summarize/execution.ts"
import { openTranscriptSearchDb } from "../src/compression/transcript-db.ts"
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts"
import { createMemoryStorage } from "./helpers.ts"

function sampleBlock(id: string, text: string, at = 1_000): Block {
  return {
    id,
    order: 1,
    tier: 1,
    height: 1,
    at,
    summary: { format: "markdown", title: "Demo", text },
    summaryTokens: 20,
    sourceTokens: 100,
    fromId: "m1",
    toId: "m2",
  }
}

describe("round-13 regressions (compressed-context)", () => {
  it("CC-1: reconcile preserves pending block when ctx.session.context throws transiently", async () => {
    const storage = createMemoryStorage()
    const pending = sampleBlock("b-pending", "pending summary")
    const state: State = {
      blocks: [],
      pending,
      pendingAt: 1_000,
      phase: 2,
      attempts: 0,
    }
    const ctx = {
      storage,
      session: {
        context: () => Promise.reject(new Error("transient RPC error")),
      },
    } as never

    const next = await reconcile(ctx, "s-r13-transient", state)
    expect(next.pending).toEqual(pending)
    expect(next.phase).toBe(2)
  })

  it("CC-2: saveSettings removes deleted model override even when defined in lower-priority config layer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-r13-layers-"))
    const globalPath = join(dir, "global.json")
    const projectPath = join(dir, "project.json")
    writeFileSync(
      globalPath,
      JSON.stringify({
        models: {
          "openai/gpt-4o": { summaryBlockPercent: 12 },
        },
      }),
      "utf8",
    )
    writeFileSync(projectPath, JSON.stringify({ showTimeline: true }), "utf8")
    clearConfigCache()
    const ctx = { location: { directory: dir } } as never

    try {
      await saveSettings(
        ctx,
        {
          ...DEFAULT_SETTINGS,
          showTimeline: true,
          models: {},
        },
        [globalPath, projectPath],
      )
      const globalAfter = JSON.parse(readFileSync(globalPath, "utf8")) as {
        readonly models?: Record<string, unknown>
      }
      expect(globalAfter.models?.["openai/gpt-4o"]).toBeUndefined()
    } finally {
      clearConfigCache()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("CC-3: blockUpdate RPC enforces per-model summaryBlockPercent override", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-r13-block-limit-"))
    const opencodeDir = join(dir, ".opencode")
    mkdirSync(opencodeDir, { recursive: true })
    const configPath = join(opencodeDir, "compressed-context.json")
    writeFileSync(
      configPath,
      JSON.stringify({
        summaryBlockPercent: 10,
        models: {
          "openai/gpt-4o": { summaryBlockPercent: 1 },
        },
      }),
      "utf8",
    )
    clearConfigCache()
    const storage = createMemoryStorage()
    const sessionID = "cc-r13-block-update"
    const block = { ...sampleBlock("b1", "short initial summary", 1_000), sourceTokens: 5_000 }
    await saveState(storage, sessionID, {
      blocks: [block],
      attempts: 0,
    })
    await storage.set(resolvedWindowKey(sessionID), 10_000)

    let handlers: Record<string, (input: unknown) => Promise<unknown>> = {}
    const ctx = {
      location: { directory: dir },
      storage,
      session: {
        get: () =>
          Promise.resolve({
            id: sessionID,
            location: { directory: dir },
            model: { providerID: "openai", id: "gpt-4o" },
          }),
      },
      rpc: {
        register: (_def: unknown, impl: Record<string, (input: unknown) => Promise<unknown>>) => {
          handlers = impl
          return Promise.resolve({
            dispose: () => {
              handlers = {}
              return Promise.resolve()
            },
          })
        },
      },
    } as never

    try {
      const disposable = await registerSettingsRpc(ctx)
      const blockUpdate = handlers["blockUpdate"]
      expect(blockUpdate).toBeDefined()

      // Window = 10_000, model override summaryBlockPercent = 1% => 100 tokens,
      // while global 10% would allow 1_000 tokens.
      const tooLongForModel = "x".repeat(2_000)
      const res = (await blockUpdate?.({
        sessionID,
        blockID: "b1",
        expectedAt: 1_000,
        text: tooLongForModel,
      })) as { readonly ok: boolean; readonly code?: string }
      expect(res.ok).toBe(false)
      expect(res.code).toBe("tooLong")
      expect((await loadState(storage, sessionID)).blocks[0]?.summary).toEqual({
        format: "markdown",
        title: "Demo",
        text: "short initial summary",
      })
      await disposable.dispose()
    } finally {
      clearConfigCache()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("CC-5: toMarkdownSummary preserves closing code fence when there is no outer wrapper fence", () => {
    const body = "# Heading\n\n```ts\nconst a = 1\n```"
    const summary = toMarkdownSummary(body)
    expect(summary.text).toBe(body)
  })

  it("CC-6: summarizeChoiceInstruction does not report out-of-range when candidate index is valid but decode fails", async () => {
    let lastError = ""
    await expect(
      summarizeChoiceInstruction({
        prompt: "choose candidate",
        candidates: [
          {
            id: "c1",
            tier: 1,
            sourceChars: 400,
            text: "source text",
          } as never,
        ],
        format: "json",
        maxChars: 500,
        generate: {
          text: () => Promise.resolve({ text: JSON.stringify({ candidate: 1 }) }),
        },
        onFailure: (reason) => {
          lastError = reason
        },
      }),
    ).rejects.toThrow()
    expect(lastError).not.toContain("outside 1..1")
  })

  it("CC-7: transcript search does not falsely match 'const c = 1' when searching for 'C++'", async () => {
    const db = await openTranscriptSearchDb(":memory:")
    try {
      db.saveBlock("s-sym", { id: "b1", fromId: "m1", toId: "m1" }, [
        {
          id: "m1",
          role: "assistant",
          content: [{ type: "text", text: "const c = 1; // just plain javascript" }],
        },
      ])
      const hits = db.search("s-sym", "C++", { limit: 10, offset: 0, sort: "relevance" })
      expect(hits).toHaveLength(0)
      expect(db.countSearch("s-sym", "C++")).toBe(0)
    } finally {
      db.close()
    }
  })
})
