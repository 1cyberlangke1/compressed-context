import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { diffConfig, diffRemovedPaths } from "../src/compression/config-file.ts"
import { registerSettingsRpc } from "../src/compression/settings-rpc.ts"
import { decodeMarkdownSummary, splitMarkdownCandidate } from "../src/compression/summarize/decode.ts"
import { openTranscriptSearchDb } from "../src/compression/transcript-db.ts"
import { summarySegments } from "../src/shared/model-summary.ts"
import { DEFAULT_SETTINGS, type ModelOverrideField } from "../src/shared/settings.ts"

describe("round-11 regressions (compressed-context)", () => {
  it("CC-1 #1: decodeMarkdownSummary preserves Markdown that embeds a JSON snippet with goal/summary keys", () => {
    const md = [
      "## Progress",
      "- Investigated API payload:",
      "```json",
      '{"goal": "demo", "summary": "nested example"}',
      "```",
      "- Next: ship fix",
    ].join("\n")

    const decoded = decodeMarkdownSummary(md)
    expect(decoded !== undefined && "format" in decoded && decoded.format === "markdown").toBe(true)
    if (decoded !== undefined && "format" in decoded && decoded.format === "markdown") {
      expect(decoded.text).toContain("## Progress")
      expect(decoded.text).toContain("- Next: ship fix")
    }
  })

  it("CC-1 #2: splitMarkdownCandidate ignores 'candidate: N' lines inside the Markdown body", () => {
    const body = [
      "## Analysis",
      "Discussed candidate selection:",
      "candidate: 2",
      "More details here.",
    ].join("\n")

    expect(splitMarkdownCandidate(body)).toBeUndefined()

    const headerFirst = "candidate: 2\n## Analysis\nDetails"
    const split = splitMarkdownCandidate(headerFirst)
    expect(split?.candidate).toBe(2)
    expect(split?.summary).toBe("## Analysis\nDetails")
  })

  it("CC-2 #1 & #2: transcript-db search paginates (offset > 0) across token-FTS and LIKE fallbacks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-r11-db-"))
    const db = await openTranscriptSearchDb(join(dir, "transcript.sqlite"))
    try {
      const msgs = Array.from({ length: 15 }, (_, i) => ({
        index: i,
        id: `m${String(i)}`,
        role: "user" as const,
        content: [{ type: "text", text: `entry ${String(i)} foo bar baz -> arrow` }],
      }))
      db.saveBlock("s1", { id: "b1", fromId: "m0", toId: "m14" }, msgs)

      // Token-FTS fallback: trigram query "foo,bar" finds 0 rows, token-FTS finds 15
      expect(db.countSearch("s1", "foo,bar")).toBe(15)
      expect(db.search("s1", "foo,bar", { limit: 10, offset: 0 }).length).toBe(10)
      expect(db.search("s1", "foo,bar", { limit: 10, offset: 10 }).length).toBe(5)

      // LIKE fallback: pure symbol "->" finds 0 in trigram and token-FTS, LIKE finds 15
      expect(db.countSearch("s1", "->")).toBe(15)
      expect(db.search("s1", "->", { limit: 10, offset: 0 }).length).toBe(10)
      expect(db.search("s1", "->", { limit: 10, offset: 10 }).length).toBe(5)
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("CC-3 #1: diffRemovedPaths and diffConfig ignore Object.prototype keys", () => {
    const current = { toString: "custom", keep: 1 }
    const next = { keep: 1 }
    expect(diffRemovedPaths(current, next)).toEqual([["toString"]])

    const a = { hasOwnProperty: 1 }
    const b = { other: 1 }
    expect(diffConfig(a, b)).toEqual({ other: 1 })
  })

  it("CC-3 #2: settingsGet handles null/undefined input without throwing TypeError", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-r11-rpc-"))
    let handlers: Record<string, (input: unknown) => Promise<unknown>> = {}
    const ctx = {
      location: { directory: dir },
      storage: {
        get: () => Promise.resolve(undefined),
        set: () => Promise.resolve(undefined),
      },
      rpc: {
        register: (_def: unknown, impl: Record<string, (input: unknown) => Promise<unknown>>) => {
          handlers = impl
          return Promise.resolve({
            [Symbol.dispose]() {
              handlers = {}
            },
          })
        },
      },
    } as never

    try {
      await registerSettingsRpc(ctx)
      const settingsGet = handlers["settingsGet"]
      expect(settingsGet).toBeDefined()
      if (settingsGet !== undefined) {
        await expect(settingsGet(undefined)).resolves.toBeDefined()
        await expect(settingsGet(null)).resolves.toBeDefined()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("CC-4 #1: summarySegments displays explicit numeric contextLimit even when native window is unknown", () => {
    const layers: Record<ModelOverrideField, "global" | "name" | "exact"> = {
      triggerPercent: "global",
      contextLimit: "exact",
      summaryBlockPercent: "global",
      summaryTotalPercent: "global",
      recentT1Blocks: "global",
      nudgeGrowthTokens: "global",
    }
    const copy = {
      modelPanel: {
        windowUnknown: "unknown",
        windowNative: (value: string) => `native ${value}`,
        wrap: (value: string) => ` (${value})`,
        sourceGlobal: "global",
        sourceName: "name",
        sourceExact: "exact",
        icons: {
          threshold: "T",
          window: "W",
          block: "B",
          total: "S",
          recent: "R",
          nudge: "N",
        },
      },
      settings: {
        limitCapped: (limit: string, native: string) => `${limit} (capped ${native})`,
        off: "off",
      },
    }

    const segments = summarySegments({
      scoped: {
        ...DEFAULT_SETTINGS,
        contextLimit: 64_000,
      },
      native: undefined,
      layers,
      copy,
    })
    const windowSeg = segments.find((s) => s.text.startsWith("W "))
    expect(windowSeg?.text).toBe("W 64k")
  })
})
