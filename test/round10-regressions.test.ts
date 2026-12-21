import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { loadServerSettings, loadSettings, saveSettings } from "../src/compression/settings.ts"
import { estimateContext, hardCeilingFromBytes } from "../src/shared/tokens.ts"

describe("round-10 regressions (compressed-context)", () => {
  it("CC-2: saveSettings with explicit layers invalidates default loadServerSettings cache", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-r10-settings-"))
    try {
      const projectCfgDir = join(dir, ".opencode")
      mkdirSync(projectCfgDir, { recursive: true })
      const projectCfg = join(projectCfgDir, "compressed-context.json")
      writeFileSync(projectCfg, JSON.stringify({ triggerPercent: 75 }), "utf8")

      const ctx = { location: { directory: dir } } as never
      const before = await loadServerSettings(ctx)
      expect(before.triggerPercent).toBe(75)

      const full = await loadSettings(ctx)
      await saveSettings(ctx, { ...full, triggerPercent: 88 }, [projectCfg])
      const after = await loadServerSettings(ctx)
      expect(after.triggerPercent).toBe(88)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("CC-4: estimateContext handles cyclic tool result .output without stack overflow", () => {
    const circular: Record<string, unknown> = {}
    circular["output"] = circular
    expect(() =>
      estimateContext({
        system: [],
        tools: {},
        messages: [
          {
            role: "assistant",
            content: [{ type: "tool-result", result: circular }],
          },
        ],
      }),
    ).not.toThrow()
  })

  it("CC-4: hardCeilingFromBytes preserves fractional bytes/mediaTokens before Math.ceil", () => {
    expect(hardCeilingFromBytes(100, 1, 0, 10.5)).toBe(127)
    expect(hardCeilingFromBytes(100.2, 0, 0, 0)).toBe(101)
  })
})
