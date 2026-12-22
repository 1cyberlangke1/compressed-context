import { describe, expect, test } from "vitest"

import { clearDeletedSessions, markSessionDeleted } from "../src/compression/deleted-sessions.ts"
import { backfillDatabaseVectors } from "../src/compression/semantic-engine.ts"
import type { TranscriptSearchDb } from "../src/compression/transcript-db.ts"
import { expireStalePending } from "../src/compression/state/transitions.ts"
import type { Block, State } from "../src/compression/state/types.ts"
import { DEFAULT_SETTINGS } from "../src/shared/settings-defaults.ts"
import { resolveForModel } from "../src/shared/settings-resolve.ts"

const sampleBlock = {
  id: "b1",
  tier: 1,
  height: 1,
  at: 1000,
  fromId: "m1",
  toId: "m2",
  sourceTokens: 50,
  summaryTokens: 10,
  order: 0,
  summary: { content: "summary" },
} as unknown as Block

describe("Round 17 regressions (compressed-context)", () => {
  test("CC-R17-1: expireStalePending resets pendingAt on clock rollback instead of prematurely committing", () => {
    const marked = 100_000
    const rolledBack = 90_000
    const state: State = {
      blocks: [],
      attempts: 0,
      pending: sampleBlock,
      pendingAt: marked,
    }
    const next = expireStalePending(state, rolledBack)
    expect(next.pending).toBeDefined()
    expect(next.pendingAt).toBe(rolledBack)
    expect(next.blocks).toHaveLength(0)
  })

  test("CC-R17-2: backfillDatabaseVectors advances cursor on mixed batches with deleted sessions", async () => {
    clearDeletedSessions()
    markSessionDeleted("deleted-r17")
    try {
      const seenBeforeIds: (number | undefined)[] = []
      let calls = 0
      const allRows = [
        { id: 10, sessionID: "deleted-r17", plainText: "x" },
        { id: 9, sessionID: "alive-r17", plainText: "hello" },
        { id: 8, sessionID: "alive-r17", plainText: "world" },
      ]
      const indexed = new Set<number>()
      const fakeDb = {
        countUnindexedVectors: () => 3,
        listUnindexedVectors: (_modelId: string, _limit: number, beforeId?: number) => {
          seenBeforeIds.push(beforeId)
          calls += 1
          if (calls > 5) return []
          return allRows.filter(
            (r) => !indexed.has(r.id) && (beforeId === undefined || r.id < beforeId),
          )
        },
        upsertVectors: (rows: readonly { readonly msgId: number }[]) => {
          for (const row of rows) indexed.add(row.msgId)
        },
      } as unknown as TranscriptSearchDb

      const fakeModel = {
        modelId: "test-model",
        dim: 4,
        encode: () => ({
          vecInt8: new Int8Array(4),
          vec1Bit: new Uint32Array(1),
        }),
      }

      const result = await backfillDatabaseVectors(fakeDb, fakeModel as never)
      expect(result.indexed).toBe(2)
      expect(seenBeforeIds[1]).toBe(8)
    } finally {
      clearDeletedSessions()
    }
  })

  test("CC-R17-4: resolveForModel must ignore prototype keys on models map", () => {
    const protoModels = Object.create({
      toString: { triggerPercent: 11 },
      "prov/m": { triggerPercent: 22 },
    }) as Record<string, never>
    const resolved = resolveForModel(
      { ...DEFAULT_SETTINGS, models: protoModels },
      { providerID: "prov", id: "m" },
    )
    expect(resolved.triggerPercent).toBe(DEFAULT_SETTINGS.triggerPercent)
    expect(resolved.contextLimit).toBe("auto")

    const resolvedId = resolveForModel(
      { ...DEFAULT_SETTINGS, models: protoModels },
      { providerID: "other", id: "toString" },
    )
    expect(resolvedId.triggerPercent).toBe(DEFAULT_SETTINGS.triggerPercent)
  })
})
