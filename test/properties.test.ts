import { describe, expect, it } from "vitest"

import { failureCooldownMs } from "../src/compression/auto/budget.ts"
import { groupCandidates, pickMergeGroup } from "../src/compression/distill.ts"
import { applyScaleTokens } from "../src/compression/estimate-scale.ts"
import { activeBlocks } from "../src/compression/render.ts"
import type { Summary } from "../src/compression/schema.ts"
import { parseState } from "../src/compression/state/parse.ts"
import { expireStalePending, MAX_RETRY_ATTEMPTS, retryPending } from "../src/compression/state/transitions.ts"
import { nextOrder, stateKey, type Block, type State } from "../src/compression/state/types.ts"
import { buildTranscript } from "../src/compression/transcript.ts"
import { extractMessagePlainText, openTranscriptSearchDb } from "../src/compression/transcript-db.ts"
import { validateSummary } from "../src/compression/validate.ts"
import { babelShapeDiagnostic, explainBabelShape, splitBabelCandidate, toBabelSummary } from "../src/compression/babel.ts"
import { createDropTracker, planCacheDrop } from "../src/compression/cache-drops.ts"
import { resolveDecompress } from "../src/compression/decompress.ts"
import { eligibilityReport, eligibleMessages, olderMessages, type MessageLike } from "../src/compression/select.ts"
import { resolveLimit } from "../src/compression/window-limit.ts"
import { addBounded, setBounded, trimBounded } from "../src/shared/bounded.ts"
import { diffRequests } from "../src/shared/cache-drops-diff.ts"
import { appendCacheDrop, dropPercent, parseCacheDrops } from "../src/shared/cache-drops-parse.ts"
import { displayWidth, truncateDisplay } from "../src/shared/display-width.ts"
import { formatTimestamp, formatTokens } from "../src/shared/format.ts"
import { diffLines, splitLines } from "../src/shared/line-diff.ts"
import { CATEGORY_KEYS, scaleTokenCategories } from "../src/shared/stats.ts"
import { totalCategories, type TokenCategories } from "../src/shared/tokens.ts"
import { hardCeilingFromBytes } from "../src/shared/tokens-ceiling.ts"
import { extractCheckpoint } from "../src/compression/adopt.ts"
import { editBlock } from "../src/compression/block-edit.ts"
import {
  acquireCompactionLock,
  endCompaction,
  isCompactionInFlight,
  isCompactionLockOwner,
  markCompactionInFlight,
  refreshCompactionLock,
} from "../src/compression/inflight.ts"
import { deriveMarkdownTitle, markdownGoal, toMarkdownSummary } from "../src/compression/markdown.ts"
import { buildNudgeText } from "../src/compression/nudge.ts"
import { sessionChains, withSessionLock } from "../src/compression/session-lock.ts"
import { gradientAt, mixRgb, parseHex, tintAt, toHex } from "../src/shared/model-color.ts"
import { usageFromWireBody } from "../src/shared/wire-usage.ts"
import { chartAxis, hitRateColor, renderBrailleChart, xAxisLabels } from "../src/tui/chart/cache-chart.ts"
import { toRgb } from "../src/tui/chart/color.ts"
import { groupOutline, splitExcerpt, timeLabel } from "../src/tui/panel/drops-format.ts"

/** Deterministic Mulberry32 PRNG (zero deps). */
function createRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1))
}

function makeMarkdownSummary(title = "Title", body = "x".repeat(220)): Summary {
  return { format: "markdown", title, text: body }
}

function makeBlock(overrides: Partial<Block> & Pick<Block, "id">): Block {
  return {
    tier: 1,
    height: 1,
    summary: makeMarkdownSummary(overrides.id),
    fromId: `m_${overrides.id}_0`,
    toId: `m_${overrides.id}_9`,
    sourceTokens: 100,
    summaryTokens: 20,
    at: 1_700_000_000_000,
    order: 1,
    ...overrides,
  }
}

describe("properties: wave 1 counterexamples & historical bug classes", () => {
  it("1. SQLite FTS5/LIKE parity, NUL-byte safety, and pagination invariants", async () => {
    const db = await openTranscriptSearchDb(":memory:")
    try {
      const rng = createRng(0x51a7e1)
      const token = "needle_xyz"
      const messages = []
      for (let i = 0; i < 30; i += 1) {
        const hasNul = i % 3 === 0
        const hasToken = i % 2 === 0
        const body = hasToken
          ? `${hasNul ? "prefix\0middle\0" : "prefix "} ${token} suffix_${i.toString()}`
          : `filler_${randInt(rng, 100, 999).toString()}`
        messages.push({
          id: `m${i.toString()}`,
          role: i % 2 === 0 ? "user" : "assistant",
          content: [{ type: "text" as const, text: body }],
        })
      }

      // Extracted plain_text must never contain NUL bytes.
      for (const msg of messages) {
        expect(extractMessagePlainText(msg)).not.toContain("\0")
      }

      db.saveBlock("s1", { id: "b1", fromId: "m0", toId: "m29" }, messages)

      const totalFts = db.countSearch("s1", token)
      expect(totalFts).toBe(15)
      const page1 = db.search("s1", token, { limit: 7, offset: 0 })
      const page2 = db.search("s1", token, { limit: 7, offset: 7 })
      const page3 = db.search("s1", token, { limit: 7, offset: 14 })
      expect(page1.length + page2.length + page3.length).toBe(totalFts)

      // Short query exercises LIKE fallback path; must still find messages that had NUL before needle.
      const likeCount = db.countSearch("s1", "xy")
      expect(likeCount).toBe(totalFts)
      const likeHits = db.search("s1", "xy", { limit: 50, offset: 0 })
      expect(likeHits.length).toBe(totalFts)

      // NUL in query string must also be safely stripped.
      expect(db.countSearch("s1", `${token.slice(0, 6)}\0${token.slice(6)}`)).toBe(totalFts)
    } finally {
      db.close()
    }
  })

  it("2. Compaction state machine: parse sanitization, cycle-safe normalizeSourceTokens, activeBlocks uniqueness, retries", () => {
    // Cycle counterexample: b2 -> b3 -> b2 must NOT corrupt b2.sourceTokens from 50 to 100.
    const cyclic = parseState({
      blocks: [
        {
          id: "b2",
          tier: 2,
          height: 2,
          summary: makeMarkdownSummary("b2"),
          fromId: "m1",
          toId: "m2",
          sourceTokens: 50,
          summaryTokens: 10,
          at: 1000,
          order: 1,
          sourceBlockIds: ["b3"],
        },
        {
          id: "b3",
          tier: 2,
          height: 2,
          summary: makeMarkdownSummary("b3"),
          fromId: "m3",
          toId: "m4",
          sourceTokens: 70,
          summaryTokens: 12,
          at: 2000,
          order: 2,
          sourceBlockIds: ["b2"],
        },
      ],
      attempts: Number.NaN,
      pendingAt: Number.POSITIVE_INFINITY,
      lastErrorAt: Number.NEGATIVE_INFINITY,
      nudgeBaselineTokens: Number.NaN,
      nudgeAnchorTokens: -10,
      nudgeCount: -3,
      distillRounds: 1.5,
      phase: Number.NaN,
    })
    expect(cyclic.blocks.find((b) => b.id === "b2")?.sourceTokens).toBe(50)
    expect(cyclic.blocks.find((b) => b.id === "b3")?.sourceTokens).toBe(70)
    expect(cyclic.attempts).toBe(0)
    expect(cyclic.pendingAt).toBeUndefined()
    expect(cyclic.lastErrorAt).toBeUndefined()
    expect(cyclic.nudgeBaselineTokens).toBeUndefined()
    expect(cyclic.nudgeAnchorTokens).toBeUndefined()
    expect(cyclic.nudgeCount).toBeUndefined()
    expect(cyclic.distillRounds).toBeUndefined()
    expect(cyclic.phase).toBeUndefined()

    // Malformed blocks with NaN / Infinity / negative fields must be dropped.
    const badBlocks = parseState({
      blocks: [
        { ...makeBlock({ id: "bad1" }), order: Number.NaN },
        { ...makeBlock({ id: "bad2" }), sourceTokens: Number.POSITIVE_INFINITY },
        { ...makeBlock({ id: "bad3" }), summaryTokens: -5 },
        { ...makeBlock({ id: "bad4" }), at: -1 },
        makeBlock({ id: "good1", order: 4 }),
      ],
    })
    expect(badBlocks.blocks.map((b) => b.id)).toEqual(["good1"])
    expect(nextOrder(badBlocks.blocks)).toBe(5)

    // nextOrder directly guarded against NaN even if injected in memory.
    expect(nextOrder([makeBlock({ id: "b1", order: Number.NaN }), makeBlock({ id: "b2", order: 3 })])).toBe(4)

    // expireStalePending must NOT force-commit on NaN.
    const pendingState: State = {
      blocks: [],
      attempts: 0,
      pending: makeBlock({ id: "p1" }),
      pendingAt: Number.NaN,
    }
    expect(expireStalePending(pendingState, Number.NaN).pending?.id).toBe("p1")
    expect(expireStalePending(pendingState, 1_000_000).pending?.id).toBe("p1")

    // activeBlocks must never return duplicate IDs when pending collides with an existing block.
    const active = activeBlocks(
      [makeBlock({ id: "b1", order: 1, summaryTokens: 10 })],
      makeBlock({ id: "b1", order: 1, summaryTokens: 99 }),
    )
    expect(active.map((b) => b.id)).toEqual(["b1"])
    expect(active[0]?.summaryTokens).toBe(99)

    // retryPending clears phase after MAX_RETRY_ATTEMPTS.
    let retryState: State = { blocks: [], attempts: 0, phase: 2 }
    for (let i = 1; i <= MAX_RETRY_ATTEMPTS; i += 1) {
      retryState = retryPending(retryState, `err-${i.toString()}`)
    }
    expect(retryState.attempts).toBe(MAX_RETRY_ATTEMPTS)
    expect(retryState.phase).toBeUndefined()
  })

  it("3. Merge selection: pickMergeGroup and groupCandidates invariants", () => {
    const rng = createRng(0x3e26e)
    const blocks = Array.from({ length: 12 }, (_, i) =>
      makeBlock({
        id: `b${(i + 1).toString()}`,
        tier: i < 4 ? 2 : 1,
        height: i < 4 ? 2 : 1,
        order: i + 1,
        summaryTokens: randInt(rng, 10, 500),
      }),
    )
    // NaN / negative / Infinity recentT1Blocks must still pick a valid group.
    expect(pickMergeGroup(blocks, Number.NaN)).toBeDefined()
    expect(pickMergeGroup(blocks, -5)).toBeDefined()
    expect(pickMergeGroup(blocks, Number.POSITIVE_INFINITY)).toBeDefined()

    for (let trial = 0; trial < 50; trial += 1) {
      const keep = randInt(rng, 0, blocks.length + 2)
      const group = pickMergeGroup(blocks, keep)
      expect(group).toBeDefined()
      if (group === undefined) return
      const candidates = groupCandidates(group)
      expect(candidates.length).toBe(group.blocks.length)
      for (let i = 1; i < candidates.length; i += 1) {
        const cur = candidates[i]
        const prev = candidates[i - 1]
        expect(cur?.sourceChars).toBeGreaterThan(prev?.sourceChars ?? 0)
      }
    }
  })

  it("4. Token adaptive scaling: scaleTokenCategories, applyScaleTokens, hardCeilingFromBytes", () => {
    // Verified counterexample: previously produced system: -2.
    const ce = scaleTokenCategories(
      { system: 2, tools: 1, tool: 1, text: 1, recent: 1, summaries: 1, media: 1 },
      4,
      { force: true },
    )
    expect(totalCategories(ce)).toBe(4)
    for (const key of CATEGORY_KEYS) {
      expect(Number.isInteger(ce[key])).toBe(true)
      expect(ce[key]).toBeGreaterThanOrEqual(0)
    }

    // Seeded fuzz across valid and pathological inputs.
    const rng = createRng(0x5ca1e)
    for (let i = 0; i < 300; i += 1) {
      const cats: TokenCategories = {
        system: i % 17 === 0 ? Number.NaN : randInt(rng, 0, 50_000),
        tools: i % 19 === 0 ? Number.POSITIVE_INFINITY : randInt(rng, 0, 50_000),
        tool: i % 23 === 0 ? -10 : randInt(rng, 0, 50_000),
        text: randInt(rng, 0, 50_000),
        recent: randInt(rng, 0, 50_000),
        summaries: randInt(rng, 0, 50_000),
        media: randInt(rng, 0, 50_000),
      }
      const target = randInt(rng, 1, 200_000)
      const scaled = scaleTokenCategories(cats, target, { force: true })
      for (const key of CATEGORY_KEYS) {
        expect(Number.isFinite(scaled[key])).toBe(true)
        expect(Number.isInteger(scaled[key])).toBe(true)
        expect(scaled[key]).toBeGreaterThanOrEqual(0)
      }
      const sanitizedSum = CATEGORY_KEYS.reduce(
        (acc, key) => acc + (Number.isFinite(cats[key]) && cats[key] > 0 ? cats[key] : 0),
        0,
      )
      if (sanitizedSum > 0) {
        expect(totalCategories(scaled)).toBe(target)
      } else {
        expect(totalCategories(scaled)).toBe(0)
      }
    }

    expect(applyScaleTokens(1000, Number.NaN)).toBe(1000)
    expect(applyScaleTokens(Number.NaN, 1.5)).toBe(0)
    expect(hardCeilingFromBytes(Number.NaN, Number.POSITIVE_INFINITY, -5, Number.NaN)).toBe(0)
  })

  it("5. Context budget cooldown and validation bounds cannot be bypassed by NaN", () => {
    expect(failureCooldownMs(Number.NaN)).toBe(0)
    expect(failureCooldownMs(-100)).toBe(0)
    expect(failureCooldownMs(MAX_RETRY_ATTEMPTS)).toBeGreaterThan(0)
    expect(Number.isFinite(failureCooldownMs(Number.POSITIVE_INFINITY))).toBe(true)

    const shortSummary = makeMarkdownSummary("Short", "abc")
    expect(validateSummary(shortSummary, 10_000, Number.NaN, Number.NaN).ok).toBe(false)
    const hugeSummary = makeMarkdownSummary("Huge", "x".repeat(30_000))
    expect(validateSummary(hugeSummary, 100_000, 10, Number.NaN).ok).toBe(false)
  })

  it("6. Bounded LRU/Map/Set size cap and undefined key eviction", () => {
    const map = new Map<string | undefined, number>()
    setBounded(map, undefined, 1, 2)
    setBounded(map, "a", 2, 2)
    setBounded(map, "b", 3, 2)
    expect(map.size).toBe(2)
    expect(map.has(undefined)).toBe(false)

    // Non-finite / non-positive max never grows unboundedly.
    setBounded(map, "c", 4, Number.NaN)
    expect(map.size).toBe(0)
    setBounded(map, "d", 5, -1)
    expect(map.size).toBe(0)
    trimBounded(map, Number.NaN)
    expect(map.size).toBe(0)

    const set = new Set<string | undefined>()
    addBounded(set, undefined, 2)
    addBounded(set, "x", 2)
    addBounded(set, "y", 2)
    expect(set.size).toBe(2)
    expect(set.has(undefined)).toBe(false)
    addBounded(set, "z", Number.NaN)
    expect(set.size).toBe(0)
  })

  it("7. Display-width and truncation handle FE0F/CJK/emoji and NaN maxWidth", () => {
    // Variation selector U+FE0F is zero-width and must not inflate column counts.
    expect(displayWidth("❤️")).toBe(displayWidth("❤"))
    expect(displayWidth(truncateDisplay("你好世界🚀✨", 6))).toBeLessThanOrEqual(6)
    expect(displayWidth(truncateDisplay("中文⚠️测试", 5))).toBeLessThanOrEqual(5)
    expect(truncateDisplay("hello", Number.NaN)).toBe("")
    expect(truncateDisplay("hello", -1)).toBe("")
  })

  it("8. Formatting: formatTokens rollover and formatTimestamp finite fallback", () => {
    expect(formatTokens(999_999.9)).toBe("1.0M")
    expect(formatTokens(999_999.9)).not.toBe("1000k")
    expect(formatTokens(9_999)).toBe("10k")
    expect(formatTokens(9_999_999)).toBe("10M")
    expect(formatTokens(Number.NaN)).toBe("0")

    expect(formatTimestamp(Number.NaN)).toBe("--")
    expect(formatTimestamp(Number.POSITIVE_INFINITY)).toBe("--")
    expect(formatTimestamp(1_700_000_000_000)).toMatch(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/)
  })

  it("9. Transcript extraction/truncation: omitted count conservation and max-char bound", () => {
    const messages = Array.from({ length: 100 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      text: `msg-${i.toString()} ${"a".repeat(3_000)}`,
      content: [],
    }))
    const text = buildTranscript(messages)
    const match = /^\[older messages omitted: (\d+)\]\n\n/.exec(text)
    expect(match).not.toBeNull()
    if (match === null) return
    const omitted = Number(match[1])
    expect(omitted).toBeGreaterThan(0)
    expect(omitted).toBeLessThan(messages.length)
    expect(text.length - match[0].length).toBeLessThanOrEqual(200_000)
    expect(text).toContain("msg-99")
  })

  it("10. Summary validation fault tolerance on malformed fields", () => {
    expect(
      validateSummary(
        {
          title: " ",
          goal: "",
          constraints: [""],
          decisions: ["ok"],
          progress: { completed: [], active: [], blocked: [] },
          open_items: [],
          files: [],
          facts: [],
        },
        10_000,
      ).ok,
    ).toBe(false)
    expect(
      validateSummary(
        { format: "babel", title: "Valid Title", goal: "Goal", text: "Valid Title\n" + "x".repeat(220) },
        10_000,
      ).ok,
    ).toBe(true)
  })
})

describe("properties: batch 2 counterexamples & invariants", () => {
  it("11. line-diff reconstruction conservation across empty, CRLF, unicode, random, and repeated inputs", () => {
    const cases: readonly (readonly [string, string])[] = [
      ["", ""],
      ["", "a\nb"],
      ["a\nb", ""],
      ["a\r\nb\r\nc", "a\nb\r\nd"],
      ["你好\n🚀✨\nline", "你好\n🎉\nline\n末尾"],
      ["same\nsame\nsame", "same\nsame"],
    ]
    for (const [leftText, rightText] of cases) {
      const rows = diffLines(leftText, rightText)
      const leftBack: string[] = []
      const rightBack: string[] = []
      let prevLeftNo = 0
      let prevRightNo = 0
      for (const row of rows) {
        if (row.kind === "same") {
          expect(row.left?.text).toBe(row.right?.text)
        }
        if (row.left !== undefined) {
          expect(row.left.no).toBe(prevLeftNo + 1)
          prevLeftNo = row.left.no
          leftBack.push(row.left.text)
        }
        if (row.right !== undefined) {
          expect(row.right.no).toBe(prevRightNo + 1)
          prevRightNo = row.right.no
          rightBack.push(row.right.text)
        }
      }
      expect(leftBack).toEqual(splitLines(leftText))
      expect(rightBack).toEqual(splitLines(rightText))
    }

    const rng = createRng(0xd1ff2026)
    const vocab = ["alpha", "beta", "gamma", "中文", "🚀", "", "const x = 1;"]
    for (let trial = 0; trial < 80; trial += 1) {
      const n = randInt(rng, 0, 60)
      const m = randInt(rng, 0, 60)
      const left = Array.from({ length: n }, () => vocab[randInt(rng, 0, vocab.length - 1)] ?? "")
      const right = Array.from({ length: m }, () => vocab[randInt(rng, 0, vocab.length - 1)] ?? "")
      const leftText = left.join("\n")
      const rightText = right.join("\n")
      const rows = diffLines(leftText, rightText)
      const leftBack = rows.flatMap((r) => (r.left === undefined ? [] : [r.left.text]))
      const rightBack = rows.flatMap((r) => (r.right === undefined ? [] : [r.right.text]))
      expect(leftBack).toEqual(splitLines(leftText))
      expect(rightBack).toEqual(splitLines(rightText))
    }
  })

  it("12. babel parser & diagnostic consistency on empty headers and non-JSON values", () => {
    const malformed = [
      "T=|G=goal\nS[body]",
      "T=title|G=\nS[body]",
      "T=\nG=goal\nS[body]",
      "T=title\nG=\nS[body]",
      "<xml><unclosed>",
      "---\nkey: [unterminated\n",
      "```\nT=onlytitle\n```",
    ]
    for (const sample of malformed) {
      expect(toBabelSummary(sample)).toBeUndefined()
      expect(explainBabelShape(sample)).toBeDefined()
    }

    // babelShapeDiagnostic must never throw on undefined, symbol, BigInt, or circular objects.
    const circular: Record<string, unknown> = {}
    circular["self"] = circular
    for (const bad of [undefined, Symbol("x"), 42n, circular, null, 123]) {
      const diag = babelShapeDiagnostic(bad, "babel")
      expect(diag?.code).toBe("SUMMARY_SHAPE")
      expect(typeof diag?.got).toBe("string")
    }

    expect(splitBabelCandidate("c=3\nT=a|G=b\nbody")?.candidate).toBe(3)
    expect(splitBabelCandidate("c=abc\nbody")).toBeUndefined()
  })

  it("13. decompress sanitizes NaN/negative inlineMax & tempCap and stays safe on missing blocks", async () => {
    const store = new Map<string, unknown>([
      [
        stateKey("s_dec"),
        {
          blocks: [makeBlock({ id: "b1", sourceTokens: 500, summaryTokens: 50 })],
          attempts: 0,
        },
      ],
    ])
    const storage = {
      get(key: string) {
        return Promise.resolve(store.get(key))
      },
      set(key: string, value: unknown) {
        store.set(key, value)
        return Promise.resolve()
      },
      remove(key: string) {
        store.delete(key)
        return Promise.resolve()
      },
    }
    const res = await resolveDecompress(
      { block: "b1" },
      { storage: storage as never },
      "s_dec",
      { inlineMax: Number.NaN, tempCap: Number.NaN, showTokens: true },
    )
    expect(res.status).toBe("ok")
    if (res.status === "ok") {
      expect(res.path).toBeUndefined()
      expect(res.inline).toContain("Block b1")
    }

    const traversal = await resolveDecompress(
      { block: "../../etc/passwd" },
      { storage: storage as never },
      "s_dec",
      { inlineMax: 1000, tempCap: -5, showTokens: false },
    )
    expect(traversal.status).toBe("error")
  })

  it("14. cache-drops math, bounds, and diff invariants resist NaN/Infinity/corrupted inputs", () => {
    expect(dropPercent(Number.NaN, 50)).toBe(0)
    expect(dropPercent(90, Number.POSITIVE_INFINITY)).toBe(0)
    expect(dropPercent(85.5, 40.25)).toBe(45.25)

    const validDrop = {
      messageID: "m1",
      at: 1000,
      prevMessageID: "m0",
      prompt: 100,
      hit: 20,
      hitRate: 20,
      prevPrompt: 100,
      prevHit: 90,
      prevHitRate: 90,
      dropPp: 70,
      cause: "system" as const,
    }
    // NaN maxRecords must NOT bypass truncation and return all items.
    expect(parseCacheDrops([validDrop, { ...validDrop, messageID: "m2", at: 2000 }], Number.NaN).length).toBe(1)
    expect(
      appendCacheDrop([validDrop, { ...validDrop, messageID: "m2", at: 2000 }], { ...validDrop, messageID: "m3", at: 3000 }, Number.NaN)
        .length,
    ).toBe(1)

    // createDropTracker must keep default bounds when passed NaN.
    const tracker = createDropTracker(Number.NaN, Number.NaN)
    for (let i = 0; i < 40; i += 1) {
      tracker.capture(`s_${i.toString()}`, { body: "abc", at: i, kind: "primary" })
    }
    expect(tracker.size()).toBeLessThanOrEqual(32)

    // planCacheDrop must ignore non-finite threshold / hitRate.
    const sample = { messageID: "m2", at: 2, input: 100, output: 10, cached: 90, hitRate: 90 }
    const prevSample = { messageID: "m1", at: 1, input: 100, output: 10, cached: 90, hitRate: 90 }
    expect(planCacheDrop({ previousSample: prevSample, sample, pair: {}, kind: "primary", threshold: Number.NaN })).toBeUndefined()

    // diffRequests handles malformed JSON and detects prefix breaks cleanly.
    expect(diffRequests("{bad json", "{also bad").cause).toBe("none")
    const identical = JSON.stringify({ model: "m", system: "s", messages: [{ role: "user", content: "hi" }] })
    expect(diffRequests(identical, identical).cause).toBe("none")
    const appended = JSON.stringify({
      model: "m",
      system: "s",
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
      ],
    })
    expect(diffRequests(identical, appended).cause).toBe("append")
    const sysChanged = JSON.stringify({ model: "m", system: "s2", messages: [{ role: "user", content: "hi" }] })
    expect(diffRequests(identical, sysChanged).cause).toBe("system")
  })

  it("15. window-limit ignores Infinity and select conserves message partitioning", async () => {
    const store = new Map<string, unknown>()
    const ctx = {
      storage: {
        get(key: string) {
          return Promise.resolve(store.get(key))
        },
        set(key: string, value: unknown) {
          store.set(key, value)
          return Promise.resolve()
        },
        remove(key: string) {
          store.delete(key)
          return Promise.resolve()
        },
      },
      model: {
        list() {
          return Promise.resolve({
            data: [{ providerID: "p", id: "m", limit: { context: Number.POSITIVE_INFINITY, output: 1024 } }],
          })
        },
      },
    }
    const resolved = await resolveLimit(ctx as never, { providerID: "p", id: "m" }, "auto", "s_inf")
    expect(resolved).toBeUndefined()
    expect(store.size).toBe(0)

    const rng = createRng(0x5e1ec7)
    for (let trial = 0; trial < 60; trial += 1) {
      const len = randInt(rng, 0, 25)
      const messages: MessageLike[] = Array.from({ length: len }, (_, i) => {
        const isCheckpointMsg = rng() < 0.2
        const role = rng() < 0.35 ? "user" : "assistant"
        return {
          id: `m_${i.toString()}`,
          role,
          content: [{ type: "text", text: isCheckpointMsg ? "[compressed context block b1]" : `msg ${i.toString()}` }],
        }
      })
      const report = eligibilityReport(messages)
      const eligible = eligibleMessages(messages)
      const older = olderMessages(messages)
      expect(report.total).toBe(messages.length)
      expect(report.eligible).toBe(eligible.length)
      expect(report.eligible + report.checkpoints + report.afterLastUser).toBeGreaterThanOrEqual(report.total)
      expect(older.length + report.checkpoints).toBe(messages.length)
    }
  })

  it("16. model-color & tui/chart/color always emit valid #rrggbb for adversarial/random inputs", () => {
    const rng = createRng(0xc010a3)
    const badStops = ["#zzzzzz", "not-a-color", "#abc", "#12345678", "", "#000000", "#FFFFFF"]
    const weirdRatios = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -100, 0, 0.5, 1, 100]
    const hexRe = /^#[\da-f]{6}$/i

    for (let i = 0; i < 80; i += 1) {
      const a = badStops[randInt(rng, 0, badStops.length - 1)] ?? ""
      const b = badStops[randInt(rng, 0, badStops.length - 1)] ?? ""
      const t = weirdRatios[randInt(rng, 0, weirdRatios.length - 1)] ?? 0
      expect(gradientAt([a, b], t)).toMatch(hexRe)
      expect(tintAt([a, b], randInt(rng, -2, 5), randInt(rng, -1, 5))).toMatch(hexRe)
      const rgb = mixRgb([randInt(rng, -50, 300), Number.NaN, Number.POSITIVE_INFINITY], [255, 0, 128], t)
      expect(toHex(rgb)).toMatch(hexRe)
    }

    expect(toRgb({ r: Number.NaN, g: 0, b: 0 })).toBeUndefined()
    expect(toRgb({ r: Number.POSITIVE_INFINITY, g: 0, b: 0 })).toBeUndefined()
    const clamped = toRgb({ r: -0.5, g: 2, b: 0.5 })
    expect(clamped).toBeDefined()
    expect(toHex(clamped ?? [0, 0, 0])).toBe("#00ff80")
    expect(parseHex("#zzzzzz")).toBeUndefined()
  })

  it("17. cache-chart handles NaN/Infinity/empty/single samples without throwing or NaN cells", () => {
    const rng = createRng(0xc4a17)
    const colors = { success: "#00ff00", warning: "#ffff00", error: "#ff0000" }
    const special = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -50, 0, 50, 100, 150]

    expect(renderBrailleChart([], Number.NaN, Number.POSITIVE_INFINITY)).toEqual([])
    expect(chartAxis(Number.NaN, Number.NaN, Number.NaN).labels.length).toBeGreaterThan(0)
    expect(xAxisLabels(Number.POSITIVE_INFINITY, Number.NaN)).toBe(" ")
    expect(xAxisLabels(Number.NaN, 10)).toHaveLength(10)

    for (let trial = 0; trial < 40; trial += 1) {
      const len = randInt(rng, 1, 20)
      const values = Array.from({ length: len }, () =>
        rng() < 0.25 ? (special[randInt(rng, 0, special.length - 1)] ?? 0) : rng() * 120 - 10,
      )
      const w = trial % 5 === 0 ? Number.NaN : randInt(rng, 1, 30)
      const h = trial % 7 === 0 ? Number.POSITIVE_INFINITY : randInt(rng, 1, 10)
      const rows = renderBrailleChart(values, w, h, (pct) => hitRateColor(pct, colors), [1, 999, -1], "#888888")
      const expectedRows = Number.isFinite(h) ? Math.max(1, Math.floor(h)) : 10
      const expectedCols = Number.isFinite(w) ? Math.max(1, Math.floor(w)) : 28
      expect(rows).toHaveLength(expectedRows)
      for (const row of rows) {
        expect(row).toHaveLength(expectedCols)
        for (const cell of row) {
          expect(cell.color).not.toContain("NaN")
        }
      }
    }
  })

  it("18. wire-usage parses hyphenated/spaced token keys and rejects negative/non-finite noise", () => {
    expect(usageFromWireBody('{"usage":{"input-tokens":120,"output-tokens":30}}')).toEqual({
      input: 120,
      output: 30,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    })
    expect(usageFromWireBody('data: {"usage":{"Input Tokens":42,"Output Tokens":8}}')).toEqual({
      input: 42,
      output: 8,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    })
    const rng = createRng(0x1a5e)
    for (let i = 0; i < 60; i += 1) {
      const p = randInt(rng, -50, 500)
      const c = randInt(rng, -50, 500)
      const h = randInt(rng, -50, 500)
      const res = usageFromWireBody(
        JSON.stringify({ usage: { prompt_tokens: p, completion_tokens: c, cached_tokens: h } }),
      )
      if (res !== undefined) {
        expect(res.input).toBeGreaterThanOrEqual(0)
        expect(res.output).toBeGreaterThanOrEqual(0)
        expect(res.cache.read).toBeGreaterThanOrEqual(0)
        expect(res.cache.write).toBeGreaterThanOrEqual(0)
        expect(Number.isFinite(res.input + res.output + res.cache.read + res.cache.write)).toBe(true)
      }
    }
  })

  it("19. markdown never splits UTF-16 surrogate pairs when clamping", () => {
    const emojiTitle = `# ${"a".repeat(59)}😀tail`
    const title = deriveMarkdownTitle(emojiTitle)
    expect(title.length).toBeLessThanOrEqual(60)
    const last = title.charCodeAt(title.length - 1)
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false)

    const emojiGoal = `# H\n${"b".repeat(159)}🚀end`
    const goal = markdownGoal(emojiGoal)
    expect(goal.length).toBeLessThanOrEqual(160)
    const goalLast = goal.charCodeAt(goal.length - 1)
    expect(goalLast >= 0xd800 && goalLast <= 0xdbff).toBe(false)

    expect(toMarkdownSummary("```md\n# Title\nBody\n```").text).toBe("# Title\nBody")
  })

  it("20. inflight markCompactionInFlight preserves lock ownership token", () => {
    const ses = "ses_b3_token_preserve"
    endCompaction(ses)
    const token = acquireCompactionLock(ses)
    expect(token).toBeDefined()
    if (token === undefined) return
    expect(isCompactionLockOwner(ses, token)).toBe(true)
    markCompactionInFlight(ses, true)
    expect(isCompactionLockOwner(ses, token)).toBe(true)
    expect(refreshCompactionLock(ses, token)).toBe(true)
    markCompactionInFlight(ses, false)
    expect(isCompactionLockOwner(ses, token)).toBe(true)
    expect(isCompactionInFlight(ses)).toBe(true)
    endCompaction(ses, token)
    expect(isCompactionInFlight(ses)).toBe(false)
  })

  it("21. session-lock releases cleanly on error and preserves FIFO order per session", async () => {
    const chains = sessionChains(Symbol("b3-test-lock"))
    const events: string[] = []
    const p1 = withSessionLock(chains, "s1", async () => {
      events.push("start1")
      await Promise.resolve()
      events.push("end1")
      throw new Error("boom")
    }).catch(() => "caught")
    const p2 = withSessionLock(chains, "s1", () => {
      events.push("start2")
      return Promise.resolve("ok2")
    })
    expect(await p1).toBe("caught")
    expect(await p2).toBe("ok2")
    expect(events).toEqual(["start1", "end1", "start2"])
    expect(chains.size).toBe(0)
  })

  it("22. drops-format, nudge, adopt & block-edit edge invariants", () => {
    expect(timeLabel(Number.NaN)).toBe("--:--")
    expect(timeLabel(Number.POSITIVE_INFINITY)).toBe("--:--")
    expect(groupOutline([])).toEqual([])
    const split = splitExcerpt({ segment: "messages[0]", offset: 0, before: "hi 😀 old", after: "hi 😀 new" })
    expect(`${split.prefix}${split.was}${split.suffix}`).toBe("hi 😀 old")
    expect(`${split.prefix}${split.now}${split.suffix}`).toBe("hi 😀 new")

    const nudge = buildNudgeText({
      growthTokens: 1000,
      categories: { system: 0, tools: 0, tool: 0, text: 0, recent: 0, summaries: 0, media: 0 },
      hasCompressed: false,
      format: "markdown",
      promptTokens: Number.POSITIVE_INFINITY,
      contextLimit: 100_000,
    })
    expect(nudge).not.toContain("Infinity")
    expect(nudge).not.toContain("NaN")

    expect(extractCheckpoint("not a checkpoint")).toBeUndefined()

    const block = makeBlock({ id: "b1", sourceTokens: 100, summaryTokens: 20 })
    const state: State = { blocks: [block], attempts: 0 }
    expect(
      editBlock({
        state,
        blockID: "missing",
        expectedAt: block.at,
        text: "# Title\nbody",
        blockChars: 500,
        totalChars: 2000,
        render: {},
      }),
    ).toEqual({ ok: false, code: "notFound" })
    expect(
      editBlock({
        state,
        blockID: "b1",
        expectedAt: block.at + 1,
        text: "# Title\nbody",
        blockChars: 500,
        totalChars: 2000,
        render: {},
      }),
    ).toEqual({ ok: false, code: "stale" })
    expect(
      editBlock({
        state,
        blockID: "b1",
        expectedAt: block.at,
        text: "# Title\nbad\u0000text",
        blockChars: 500,
        totalChars: 2000,
        render: {},
      }),
    ).toEqual({ ok: false, code: "nul" })
  })
})

