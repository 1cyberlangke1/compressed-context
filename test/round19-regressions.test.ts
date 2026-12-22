import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "vitest"

import { editBlock } from "../src/compression/block-edit.ts"
import { toMarkdownSummary } from "../src/compression/markdown.ts"
import { normalizeSummary } from "../src/compression/normalize.ts"
import { buildTranscript } from "../src/compression/transcript.ts"
import { openTranscriptSearchDb } from "../src/compression/transcript-db.ts"
import { migrateLegacyTranscripts } from "../src/compression/transcript-migration.ts"
import { mergeMetadata } from "../src/shared/stats.ts"
import type { Block, State, StorageLike } from "../src/compression/state.ts"
import type { ScanStorageLike } from "../src/shared/scan.ts"

function hasLoneHighSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return true
    }
  }
  return false
}

describe("Round 19 regressions (compressed-context)", () => {
  test("CC-R19-A-1: editBlock chainBudget uses priceText consistently for CJK and digits", () => {
    const baseBlock: Block = {
      id: "b1",
      tier: 0,
      height: 1,
      order: 0,
      fromId: "m1",
      toId: "m2",
      sourceTokens: 5000,
      summaryTokens: 100,
      at: 1000,
      summary: toMarkdownSummary("# t\nbody"),
    }
    const state: State = { blocks: [baseBlock], attempts: 0 }
    const render = { showTimeline: false, showBlockTokens: false }

    // 1000 CJK chars: countText=1000 (>900), priceText≈833 (<=900)
    const cjkOutcome = editBlock({
      state,
      blockID: "b1",
      expectedAt: 1000,
      text: `# 标题\n${"汉".repeat(950)}`,
      blockChars: 5000,
      totalChars: 900,
      render,
      mode: "inplace",
    })
    expect(cjkOutcome.ok).toBe(true)

    // 1000 ASCII digits: countText=250 (<=400), priceText≈512 (>400)
    const digitOutcome = editBlock({
      state,
      blockID: "b1",
      expectedAt: 1000,
      text: `# t\n${"1".repeat(950)}`,
      blockChars: 5000,
      totalChars: 400,
      render,
      mode: "tail",
    })
    expect(digitOutcome.ok).toBe(false)
    if (!digitOutcome.ok) expect(digitOutcome.code).toBe("chainBudget")
  })

  test("CC-R19-A-3: mergeMetadata merges (lastEstimate, lastReal) atomically", () => {
    const merged = mergeMetadata(
      {
        "compressed-context": {
          system: 0,
          tools: 0,
          tool: 0,
          text: 0,
          recent: 0,
          summaries: 0,
          media: 0,
          estimatedTotal: 1000,
          at: 1,
          lastEstimate: 1000,
          lastReal: 1200,
        },
      },
      {
        system: 0,
        tools: 0,
        tool: 0,
        text: 0,
        recent: 0,
        summaries: 0,
        media: 0,
        estimatedTotal: 5000,
        at: 2,
        lastEstimate: 5000,
      },
    )
    const entry = merged["compressed-context"] as Record<string, unknown>
    expect(entry["lastEstimate"]).toBe(1000)
    expect(entry["lastReal"]).toBe(1200)
  })

  test("CC-R19-A-4: normalizeSummary and buildTranscript do not split UTF-16 surrogate pairs", () => {
    const normalized = normalizeSummary({ goal: "g", title: `${"a".repeat(79)}😀` }) as { title: string }
    expect(hasLoneHighSurrogate(normalized.title)).toBe(false)

    const transcript = buildTranscript([
      {
        role: "user",
        content: [{ type: "tool-result", name: "t", result: `${"a".repeat(1999)}😀` }],
      },
    ])
    expect(hasLoneHighSurrogate(transcript)).toBe(false)
  })

  test("CC-R19-C-1..3: ci-plugin-load.mjs validates timeout, quotes cmd.exe /s /c safely, and races proc.exited", () => {
    const src = readFileSync(join(process.cwd(), "scripts", "ci-plugin-load.mjs"), "utf8")
    expect(src).toMatch(/Number\.isFinite\(rawTimeout\)/)
    expect(src).toMatch(/proc\.exited/)
    expect(src).toMatch(/`"\$\{.*joined.*\}"`|"\\"\$\{/)
  })

  test("CC-R19-D-1: migrateLegacyTranscripts tolerates sub-ms / minor future mtimeMs (macOS APFS) without stealing fresh lock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-r19-lock-"))
    const db = await openTranscriptSearchDb(join(dir, "search.sqlite"))
    try {
      const storage: StorageLike & ScanStorageLike = {
        get: () => Promise.resolve(undefined),
        set: () => Promise.resolve(),
        remove: () => Promise.resolve(),
        scan: () =>
          Promise.resolve({
            entries: [{ key: "compression:transcript:ses_lock:b1:manifest", value: { version: 1 } }],
          }),
      }
      const lockPath = join(dir, "migrate.lock")
      writeFileSync(lockPath, "")
      // Simulate macOS APFS sub-ms / minor future mtimeMs (st.mtimeMs > Date.now())
      const slightlyFuture = new Date(Date.now() + 500)
      utimesSync(lockPath, slightlyFuture, slightlyFuture)
      const skipped = await migrateLegacyTranscripts(storage, db, { batchYield: false, lockPath })
      expect(skipped.skipped).toBe(true)
      expect(existsSync(lockPath)).toBe(true)

      // Far-future corrupt timestamp (> 5s) should still be reclaimed
      const farFuture = new Date(Date.now() + 60_000)
      utimesSync(lockPath, farFuture, farFuture)
      const reclaimed = await migrateLegacyTranscripts(storage, db, { batchYield: false, lockPath })
      expect(reclaimed.skipped).toBe(false)
      expect(existsSync(lockPath)).toBe(false)
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
