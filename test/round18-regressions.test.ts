import { existsSync, mkdtempSync, rmSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "vitest"

import { promptTokensFrom, rememberPromptTokens, cachedPromptTokens } from "../src/compression/auto/prompt-tokens.ts"
import { allCorrectionsPresentInSummary } from "../src/compression/block-correction.ts"
import { reconcileAll } from "../src/compression/events/cleanup.ts"
import { blockMarker } from "../src/compression/render.ts"
import { deliverPaginatedText } from "../src/compression/search-context-render.ts"
import { executeSearchContext } from "../src/compression/search-context-tool.ts"
import { mergeCoverageGatedHybrid } from "../src/compression/search-tokenize.ts"
import { openSqlite } from "../src/compression/sqlite-adapter.ts"
import { nextBlockId, stateKey, type Block } from "../src/compression/state/types.ts"
import { createTempFileStore } from "../src/compression/temp-files.ts"
import { buildSnippet } from "../src/compression/transcript-db-query.ts"
import { saveTranscript } from "../src/compression/transcript-store.ts"
import { createKernel } from "../src/core/kernel.ts"
import { en } from "../src/i18n/en.ts"
import { errorText } from "../src/shared/error-text.ts"
import { modelTint } from "../src/shared/model-color.ts"
import { summarySegments } from "../src/shared/model-summary.ts"
import { toolResultText } from "../src/shared/parts.ts"
import {
  CONTEXT_LIMIT_SETTING,
  MODEL_OVERRIDE_SPEC,
  SETTINGS_SPEC,
  normalizeOptionalRecord,
  normalizeRecord,
  parseStrictRecord,
  pruneRecord,
} from "../src/shared/schema-kit.ts"
import { DEFAULT_SETTINGS } from "../src/shared/settings-defaults.ts"
import { parseSummaryPercent, percentToChars } from "../src/shared/settings-parse.ts"
import { parseStats, scaleTokenCategories } from "../src/shared/stats.ts"
import { buildPickerOptions } from "../src/tui/settings/models.ts"
import { createTabBuilders } from "../src/tui/settings/tab-helpers.ts"

const makeBlock = (id: string, text = "summary"): Block =>
  ({
    id,
    tier: 1,
    height: 1,
    at: 1000,
    fromId: "m1",
    toId: "m2",
    sourceTokens: 50,
    summaryTokens: 10,
    order: 0,
    summary: { format: "markdown", text },
  }) as unknown as Block

describe("Round 18 regressions (compressed-context)", () => {
  test("CC-R18-A-1: modelTint prioritizes modelID over providerID", () => {
    expect(modelTint("claude-3-5-sonnet", "google")).toEqual(["#D97757"])
    expect(modelTint("gpt-4o", "google")).toEqual(["#10A37F"])
  })

  test("CC-R18-A-2: summarySegments guards non-finite recentT1Blocks", () => {
    const segs = summarySegments({
      scoped: { ...DEFAULT_SETTINGS, contextLimit: "auto", recentT1Blocks: Number.NaN },
      native: 200_000,
      layers: {
        triggerPercent: "global",
        contextLimit: "global",
        summaryBlockPercent: "global",
        summaryTotalPercent: "global",
        recentT1Blocks: "global",
        nudgeGrowthTokens: "global",
      },
      copy: en,
    })
    const recentSeg = segs.find((s) => s.text.includes(en.modelPanel.icons.recent))
    expect(recentSeg?.text).not.toContain("NaN")
    expect(recentSeg?.text).toContain("0")
  })

  test("CC-R18-A-3: errorText never returns undefined when JSON.stringify returns undefined", () => {
    const out = errorText({ toJSON: () => undefined })
    expect(typeof out).toBe("string")
    expect(out.length).toBeGreaterThan(0)
  })

  test("CC-R18-B-1: scaleTokenCategories handles huge targetTotal without spinning", () => {
    // 1e20 / 3 has huge floating-point remainder diff (>1e4); linear loop would spin for huge numbers
    const scaled = scaleTokenCategories(
      { system: 1, tools: 1, tool: 1, text: 0, recent: 0, summaries: 0, media: 0 },
      1e22,
      { force: true },
    )
    expect(Number.isFinite(scaled.system)).toBe(true)
    expect(scaled.system + scaled.tools + scaled.tool).toBeGreaterThan(0)
  })

  test("CC-R18-B-2: schema-kit record helpers ignore inherited prototype keys", () => {
    const proto = { triggerPercent: 77, contextLimit: 123_456 }
    const obj = Object.create(proto) as Record<string, unknown>
    expect(normalizeRecord(SETTINGS_SPEC, obj).triggerPercent).toBe(DEFAULT_SETTINGS.triggerPercent)
    expect(normalizeOptionalRecord(MODEL_OVERRIDE_SPEC, obj)).toEqual({})
    expect(parseStrictRecord(SETTINGS_SPEC, obj, ["triggerPercent"])).toBeUndefined()
    const pruned = pruneRecord(
      MODEL_OVERRIDE_SPEC,
      Object.create({ triggerPercent: 77 }) as Partial<{ triggerPercent: number }>,
      { triggerPercent: 80 },
    )
    expect(pruned).toBeUndefined()
  })

  test("CC-R18-B-3 & B-4: percentToChars and parseSummaryPercent reject non-finite/hex/scientific inputs", () => {
    expect(percentToChars(Number.NaN, 100_000)).toBeUndefined()
    expect(percentToChars(-5, 100_000)).toBeUndefined()
    expect(percentToChars(Number.POSITIVE_INFINITY, 100_000)).toBeUndefined()
    expect(parseSummaryPercent("0x10%", 100_000)).toBeUndefined()
    expect(parseSummaryPercent("0b1010%", 100_000)).toBeUndefined()
    expect(parseSummaryPercent("0o10%", 100_000)).toBeUndefined()
    expect(parseSummaryPercent("1e1%", 100_000)).toBeUndefined()
    expect(parseSummaryPercent("10%", 100_000)).toBe(10)
    expect(parseSummaryPercent("2.5%", 100_000)).toBe(2.5)
  })

  test("CC-R18-B-5: CONTEXT_LIMIT_SETTING.parseStrict rejects unmigrated shorthand strings", () => {
    expect(CONTEXT_LIMIT_SETTING.isValid("200k")).toBe(false)
    expect(CONTEXT_LIMIT_SETTING.parseStrict("200k")).toBeUndefined()
    expect(CONTEXT_LIMIT_SETTING.parseStrict(200_000)).toBe(200_000)
    expect(CONTEXT_LIMIT_SETTING.parseStrict("auto")).toBe("auto")
  })

  test("CC-R18-B-6: parseStats ignores inherited prototype keys", () => {
    const proto = {
      system: 1,
      tools: 1,
      tool: 1,
      text: 1,
      recent: 1,
      summaries: 1,
      media: 1,
      estimatedTotal: 7,
      at: 1000,
    }
    const empty: unknown = Object.create(proto)
    expect(parseStats(empty)).toBeUndefined()
  })

  test("CC-R18-B-7: toolResultText falls through when content is null", () => {
    expect(toolResultText({ content: null, output: "ok" })).toBe("ok")
    expect(toolResultText({ content: null, output: null, value: "fallback" })).toBe("fallback")
  })

  test("CC-R18-C-1: saveTranscript surfaces synchronous throws in messageWrites", async () => {
    const storage = {
      get: () => Promise.resolve(undefined),
      set: (key: string) => {
        if (key.includes(":msg:")) throw new Error("sync set boom")
        return Promise.resolve()
      },
      delete: () => Promise.resolve(undefined),
      list: () => Promise.resolve([]),
    }
    await expect(
      saveTranscript(
        storage as never,
        "s1",
        { id: "b1", fromId: "m1", toId: "m1" },
        [{ id: "m1", role: "user", content: "hi" } as never],
      ),
    ).rejects.toThrow("sync set boom")
  })

  test("CC-R18-C-2 & C-6: temp-files protects newly written file on clock rollback and guards sweep maxAgeMs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-r18-temp-"))
    try {
      const store = createTempFileStore({ directory: dir, cap: 1, maxAgeMs: Number.NaN })
      const p1 = await store.writeText("s1", "b1", "first", 1)
      const future = new Date(Date.now() + 3_600_000)
      utimesSync(p1, future, future)
      const p2 = await store.writeText("s1", "b2", "second", 1)
      expect(existsSync(p2)).toBe(true)

      const removed = await store.sweep()
      expect(removed).toBe(0)
      expect(existsSync(p2)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("CC-R18-C-3: runSearchContext Mode 3A omits nextOffset when slice is empty", async () => {
    const fakeDb = {
      hasBlock: () => true,
      countBlockMessages: () => 10,
      loadBlockMessages: () => [],
    }
    const res = await executeSearchContext(
      { block: "b1", full: true, offset: 0, limit: 10 },
      { storage: {} } as never,
      "s1",
      { db: fakeDb as never },
    )
    expect(res.output.nextOffset).toBeUndefined()
  })

  test("CC-R18-C-4: deliverPaginatedText validates inlineMax >= 2 and finite", async () => {
    const res1 = await deliverPaginatedText({
      body: "😀hello",
      sessionID: "s1",
      tag: "b1",
      inlineMax: 1,
      tempCap: 0,
      charOffset: 0,
      explicitCharOffset: true,
      showTokens: false,
    })
    expect(res1.output.nextCharOffset).not.toBe(0)
    expect(res1.content).toContain("😀")

    const resNaN = await deliverPaginatedText({
      body: "hello",
      sessionID: "s1",
      tag: "b1",
      inlineMax: Number.NaN,
      tempCap: 0,
      charOffset: 0,
      explicitCharOffset: true,
      showTokens: false,
    })
    expect(resNaN.content).toBe("hello")
  })

  test("CC-R18-C-5: sqlite-adapter forwards finalize() on prepared statements", async () => {
    const db = await openSqlite(":memory:")
    try {
      const stmt = db.prepare("SELECT 1 AS n") as { finalize?: () => void; get: () => unknown }
      expect(typeof stmt.finalize).toBe("function")
      expect(stmt.get()).toEqual({ n: 1 })
      expect(() => stmt.finalize?.()).not.toThrow()
    } finally {
      db.close()
    }
  })

  test("CC-R18-C-7: mergeCoverageGatedHybrid guards NaN bm25TopCoverage", () => {
    const ranked = mergeCoverageGatedHybrid({
      bm25: [{ id: 1, score: 5 }],
      vector: [{ id: 2, score: 0.9 }],
      bm25TopCoverage: Number.NaN,
      limit: 5,
    })
    expect(ranked.length).toBeGreaterThan(0)
    expect(ranked.every((r) => Number.isFinite(r.score))).toBe(true)
  })

  test("CC-R18-C-8: buildSnippet handles negative or non-finite maxChars safely", () => {
    expect(buildSnippet("abcdefghij", [], -5)).toBe("")
    expect(buildSnippet("abcdefghij", [], 0)).toBe("")
    expect(buildSnippet("abcdefghij", [], Number.NaN)).toBe("")
  })

  test("CC-R18-D-1: reconcileAll does not abort when session.get resolves to undefined", async () => {
    const visited: string[] = []
    const ctx = {
      location: { type: "local", path: "/tmp" },
      storage: {
        scan: () =>
          Promise.resolve({
            entries: [
              { key: stateKey("s1"), value: {} },
              { key: stateKey("s2"), value: {} },
            ],
          }),
        get: () => Promise.resolve(undefined),
        set: () => Promise.resolve(undefined),
        delete: () => Promise.resolve(undefined),
      },
      session: {
        get: ({ sessionID }: { sessionID: string }) => {
          visited.push(sessionID)
          return Promise.resolve(undefined)
        },
      },
    }
    await reconcileAll(ctx as never)
    expect(visited).toEqual(["s1", "s2"])
  })

  test("CC-R18-D-2: prompt-tokens rejects non-finite token totals", () => {
    const fakeCtx = {} as never
    rememberPromptTokens(fakeCtx, "s-inf", {
      input: Number.POSITIVE_INFINITY,
      cache: { read: 0, write: 0 },
    })
    expect(cachedPromptTokens(fakeCtx, "s-inf")).toBeUndefined()
    expect(
      promptTokensFrom([
        {
          type: "assistant",
          tokens: { input: Number.POSITIVE_INFINITY, cache: { read: 0, write: 0 } },
        } as never,
      ]),
    ).toBeUndefined()
  })

  test("CC-R18-D-3: nextBlockId ignores non-decimal/unsafe scientific block IDs", () => {
    const next = nextBlockId([makeBlock("b1"), makeBlock("b1e20")])
    expect(next).toBe("b2")
  })

  test("CC-R18-D-4: allCorrectionsPresentInSummary does not truncate on quoted header prefix", () => {
    const quotedBody = "Summary text\n\n[Compressed conversation section #fake] quoted example\nrest"
    const summary = `${blockMarker("b1")}\n\n${quotedBody}`
    const blocks = [makeBlock("b1", "old")]
    const corrections = [
      {
        blockID: "b1",
        baseAt: 1000,
        summary: { format: "markdown", text: quotedBody },
        summaryTokens: 20,
      },
    ]
    expect(allCorrectionsPresentInSummary(summary, blocks, corrections as never)).toBe(true)
  })

  test("CC-R18-E-5: buildPickerOptions and createTabBuilders ignore inherited prototype keys", () => {
    const protoOverrides = Object.create({
      "prov/toString": { triggerPercent: 70 },
      toString: { triggerPercent: 70 },
    }) as Record<string, never>
    const opts = buildPickerOptions({
      entries: [{ providerID: "prov", id: "toString", name: "ToStr", limit: 100_000 }],
      overrides: protoOverrides,
      currentKey: undefined,
      copy: en,
    })
    expect(opts.every((o) => !(o.footer ?? "").includes(en.settings.modelConfigured))).toBe(true)

    const builders = createTabBuilders({
      settings: { ...DEFAULT_SETTINGS, models: protoOverrides },
      copy: en,
      scope: "toString",
      windowTokens: 100_000,
      updateSettings: () => Promise.resolve(undefined),
    })
    const row = builders.stepperRow({
      id: "threshold",
      label: "Threshold",
      field: "triggerPercent",
      display: "80%",
      initialEdit: "80",
      placeholder: "60-95",
      onStep: () => Promise.resolve(undefined),
      parse: () => undefined,
      onCommit: () => Promise.resolve(undefined),
    })
    expect(row.kind === "stepper" ? row.badge : undefined).toBe("inherited")
  })

  test("CC-R18-E-9: kernel deriveToolVisibility ignores inherited prototype setting keys", () => {
    const kernel = createKernel([
      {
        name: "f1",
        tool: "my_tool",
        settingKey: "toString",
      },
    ])
    const protoSettings = Object.create({ toString: true }) as Record<string, unknown>
    expect(kernel.hiddenTools(protoSettings, false)).toContain("my_tool")
  })
})
