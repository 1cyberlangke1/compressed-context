import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { clearStalePhaseIfWithinBudget } from "../src/compression/auto/budget.ts"
import { buildCorrectionNotice, injectPendingCorrections } from "../src/compression/block-correction.ts"
import { reconcileAll } from "../src/compression/events/cleanup.ts"
import { handleCompactionEvent } from "../src/compression/events/compaction.ts"
import {
  clearCompactionFailureRecorded,
  markCompactionFailureRecorded,
} from "../src/compression/inflight.ts"
import { renderAll } from "../src/compression/render.ts"
import { registerSettingsRpc } from "../src/compression/settings-rpc.ts"
import { loadState, saveState, type Block, type State } from "../src/compression/state.ts"
import { DEFAULT_SETTINGS, resolveForModel } from "../src/shared/settings.ts"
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

describe("round-12 regressions (compressed-context)", () => {
  it("CC-1: session.compaction.failed does not double-increment attempts when hook already recorded failure", async () => {
    const storage = createMemoryStorage()
    const ctx = {
      storage,
      session: { context: () => Promise.resolve([]) },
    } as never
    const sessionID = "cc-r12-double-attempts"
    const initial: State = {
      blocks: [],
      pending: sampleBlock("b-pending", "pending text"),
      pendingAt: Date.now(),
      phase: 2,
      attempts: 1,
      lastError: "hook failed",
      lastErrorAt: Date.now(),
    }
    await saveState(storage, sessionID, initial)

    markCompactionFailureRecorded(sessionID)
    try {
      await handleCompactionEvent(ctx, "failed", sessionID, "hook failed")
      const after = await loadState(storage, sessionID)
      expect(after.attempts).toBe(1)
      expect(after.pending).toBeUndefined()
      expect(after.pendingAt).toBeUndefined()
      expect(after.phase).toBe(2)

      // Subsequent genuine failure without hook recording should still increment attempts
      await handleCompactionEvent(ctx, "failed", sessionID, "host failed")
      const afterSecond = await loadState(storage, sessionID)
      expect(afterSecond.attempts).toBe(2)
    } finally {
      clearCompactionFailureRecorded(sessionID)
    }
  })

  it("CC-2: clearStalePhaseIfWithinBudget preserves merge phase when windowTokens is unknown or tiny", async () => {
    const storage = createMemoryStorage()
    const ctx = { storage } as never
    const sessionID = "cc-r12-phase-window"
    const initial: State = {
      blocks: [sampleBlock("b1", "summary body")],
      phase: 2,
      attempts: 0,
    }
    await saveState(storage, sessionID, initial)
    const settings = resolveForModel(DEFAULT_SETTINGS, undefined)

    await clearStalePhaseIfWithinBudget(ctx, sessionID, initial, settings, undefined)
    expect((await loadState(storage, sessionID)).phase).toBe(2)

    await clearStalePhaseIfWithinBudget(ctx, sessionID, initial, settings, 8_000)
    expect((await loadState(storage, sessionID)).phase).toBe(2)

    await clearStalePhaseIfWithinBudget(ctx, sessionID, initial, settings, 200_000)
    expect((await loadState(storage, sessionID)).phase).toBeUndefined()
  })

  it("CC-3: reconcileAll folds in pendingCorrections even when state.pending is absent", async () => {
    const storage = createMemoryStorage()
    const sessionID = "cc-r12-reconcile-corrections"
    const block = sampleBlock("b1", "old text", 1_000)
    const correctedBlock: Block = {
      ...block,
      summary: { format: "markdown", title: "Demo", text: "corrected text" },
      summaryTokens: 25,
    }
    const state: State = {
      blocks: [block],
      attempts: 0,
      pendingCorrections: [
        {
          blockID: "b1",
          baseAt: 1_000,
          summary: { format: "markdown", title: "Demo", text: "corrected text" },
          summaryTokens: 25,
          at: 2_000,
        },
      ],
    }
    await saveState(storage, sessionID, state)

    const summaryWithCorrection = renderAll([correctedBlock])
    const location = { directory: "/repo/test" }
    const ctx = {
      location,
      storage,
      session: {
        get: () => Promise.resolve({ id: sessionID, location }),
        context: () =>
          Promise.resolve([
            { type: "compaction", status: "completed", summary: summaryWithCorrection },
          ]),
      },
    } as never

    await reconcileAll(ctx)
    const after = await loadState(storage, sessionID)
    expect(after.pendingCorrections).toBeUndefined()
    expect(after.blocks[0]?.summary).toEqual({ format: "markdown", title: "Demo", text: "corrected text" })
  })

  it("CC-4: injectPendingCorrections re-injects v1 after v1 -> v2 -> v1 revert", async () => {
    const storage = createMemoryStorage()
    const sessionID = "cc-r12-correction-revert"
    const block = sampleBlock("b1", "original", 1_000)
    const corrV1 = [
      {
        blockID: "b1",
        baseAt: 1_000,
        summary: { format: "markdown" as const, title: "Demo", text: "v1 text" },
        summaryTokens: 10,
        at: 2_000,
      },
    ]
    const corrV2 = [
      {
        blockID: "b1",
        baseAt: 1_000,
        summary: { format: "markdown" as const, title: "Demo", text: "v2 text" },
        summaryTokens: 10,
        at: 3_000,
      },
    ]
    const noticeV1 = buildCorrectionNotice([block], corrV1)
    const noticeV2 = buildCorrectionNotice([block], corrV2)
    expect(noticeV1).toBeDefined()
    expect(noticeV2).toBeDefined()

    await saveState(storage, sessionID, {
      blocks: [block],
      attempts: 0,
      pendingCorrections: corrV1,
    })

    const messages = [
      { role: "user", content: [{ type: "text", text: noticeV1 ?? "" }] },
      { role: "assistant", content: [{ type: "text", text: "ack v1" }] },
      { role: "user", content: [{ type: "text", text: noticeV2 ?? "" }] },
      { role: "assistant", content: [{ type: "text", text: "ack v2" }] },
    ]
    const ctx = {
      storage,
      session: { prompt: () => Promise.resolve() },
    } as never

    const injected = await injectPendingCorrections({ ctx, sessionID, messages })
    expect(injected).toBe(noticeV1)
    expect(messages.length).toBe(5)

    // Calling again immediately when latest correction is already v1 should be idempotent
    const second = await injectPendingCorrections({ ctx, sessionID, messages })
    expect(second).toBeUndefined()
    expect(messages.length).toBe(5)
  })

  it("CC-5 & CC-6: settingsSet trims trailing slashes on searchSemanticEndpointUrl before validation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-r12-rpc-"))
    const configPath = join(dir, "compressed-context.json")
    let handlers: Record<string, (input: unknown) => Promise<unknown>> = {}
    const ctx = {
      location: { directory: dir },
      storage: createMemoryStorage(),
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
      const settingsSet = handlers["settingsSet"]
      const settingsGet = handlers["settingsGet"]
      expect(settingsSet).toBeDefined()
      expect(settingsGet).toBeDefined()

      const res = (await settingsSet?.({
        searchSemanticEndpointUrl: "  http://127.0.0.1:11434///  ",
        layers: [configPath],
      })) as { readonly ok: boolean }
      expect(res.ok).toBe(true)

      const loaded = (await settingsGet?.({ layers: [configPath] })) as {
        readonly searchSemanticEndpointUrl?: string
      }
      expect(loaded.searchSemanticEndpointUrl).toBe("http://127.0.0.1:11434")
      await disposable.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
