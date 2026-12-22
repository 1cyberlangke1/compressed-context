import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { toBabelSummary } from "../src/compression/babel.ts"
import { diffRemovedPaths } from "../src/compression/config-file.ts"
import { toMarkdownSummary } from "../src/compression/markdown.ts"
import { splitMarkdownCandidate } from "../src/compression/summarize/decode.ts"
import { openTranscriptSearchDb } from "../src/compression/transcript-db.ts"
import { buildSnippet } from "../src/compression/transcript-db-query.ts"
import { effectiveLimit } from "../src/compression/window-limit.ts"
import { normalizeSemanticEndpointUrl } from "../src/shared/schema-kit.ts"

describe("round-15 regressions (compressed-context)", () => {
  it("CC-A-1: splitMarkdownCandidate preserves inner fenced code block closing fence", () => {
    const out = splitMarkdownCandidate("```markdown\ncandidate: 2\n# Title\n\n```ts\nconst x = 1\n```\n```")
    expect(out?.candidate).toBe(2)
    expect(out?.summary).toBe("# Title\n\n```ts\nconst x = 1\n```")
  })

  it("CC-A-2: toMarkdownSummary does not strip fences across two separate blocks", () => {
    const input = "```markdown\n# First\n```\nprose\n```ts\nconst a = 1\n```"
    expect(toMarkdownSummary(input).text).toBe(input)
  })

  it("CC-A-3: toBabelSummary keeps inner fences and rejects missing newline after fence info string", () => {
    const nested = toBabelSummary("```babel\nT=Demo|G=Goal\nS[a]\n```ts\nconst x = 1\n```\n```")
    expect(nested?.text).toContain("```ts\nconst x = 1\n```")
    expect(toBabelSummary("```textT=A|G=B\nS[a]")).toBeUndefined()
  })

  it("CC-B-1: transcript db search does not false-positive match stripped non-ASCII/symbols via token FTS fallback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-r15-fts-"))
    try {
      const db = await openTranscriptSearchDb(join(dir, "transcript.db"))
      try {
        db.saveBlock(
          "s1",
          {
            id: "b1",
            fromId: "m0",
            toId: "m2",
            fromIndex: 0,
            toIndex: 2,
            summaryText: "t",
            createdAt: 0,
          } as never,
          [
            { role: "user", content: [{ type: "text", text: "I said na ve yesterday." }] },
            { role: "user", content: [{ type: "text", text: "今日は野家に行きました。" }] },
            { role: "user", content: [{ type: "text", text: "foo bar baz" }] },
          ],
        )
        expect(db.search("s1", "naïve")).toHaveLength(0)
        expect(db.search("s1", "𠮷野家")).toHaveLength(0)
        expect(db.search("s1", 'bar"baz')).toHaveLength(0)
      } finally {
        db.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("CC-B-2: buildSnippet does not slice inside UTF-16 surrogate pairs", () => {
    const text = `${"a".repeat(219)}🚀${"b".repeat(50)}`
    const snippet = buildSnippet(text, ["nonexistent"], 220)
    const lastCode = snippet.charCodeAt(snippet.length - 2)
    expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false)
  })

  it("CC-C-4: effectiveLimit rejects Infinity", async () => {
    const storage = {
      get: () => Promise.resolve(Number.POSITIVE_INFINITY),
      set: () => Promise.resolve(),
      remove: () => Promise.resolve(),
    } as never
    expect(await effectiveLimit(storage, "s1")).toBeUndefined()
  })

  it("CC-C-7: diffRemovedPaths ignores UNSAFE_CONFIG_KEYS", () => {
    const current = JSON.parse('{"models":{"__proto__":{"triggerPercent":50},"safe":{"triggerPercent":60}}}') as Record<
      string,
      unknown
    >
    const removed = diffRemovedPaths(current, { models: {} })
    expect(removed.some((p) => p.includes("__proto__"))).toBe(false)
  })

  it("CC-C-8: normalizeSemanticEndpointUrl rejects bare trailing ? or #", () => {
    expect(normalizeSemanticEndpointUrl("https://example.com?")).toBeUndefined()
    expect(normalizeSemanticEndpointUrl("https://example.com#")).toBeUndefined()
  })
})
