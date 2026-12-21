import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

const scriptPath = resolve("scripts/cache-check.mjs")
const dirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cache-check-test-"))
  dirs.push(dir)
  return dir
}

function runCacheCheck(args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [scriptPath, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
    return { status: 0, stdout, stderr: "" }
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string }
    return {
      status: failed.status ?? 1,
      stdout: failed.stdout ?? "",
      stderr: failed.stderr ?? "",
    }
  }
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe("scripts/cache-check.mjs", () => {
  it("classifies identical prefix bytes as strict (exit 0)", () => {
    const dir = makeTempDir()
    const before = join(dir, "before.json")
    const after = join(dir, "after.json")
    writeFileSync(before, '{"messages":[{"role":"user","content":"hi"}]', "utf8")
    writeFileSync(after, '{"messages":[{"role":"user","content":"hi"}],"extra":1}', "utf8")

    const result = runCacheCheck([before, after])
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toContain("strict:")
  })

  it("classifies appended tail messages as json-tail (exit 0)", () => {
    const dir = makeTempDir()
    const before = join(dir, "before.json")
    const after = join(dir, "after.json")
    writeFileSync(
      before,
      JSON.stringify({ model: "m", messages: [{ role: "user", content: "one" }] }),
      "utf8",
    )
    writeFileSync(
      after,
      JSON.stringify({
        model: "m",
        messages: [
          { role: "user", content: "one" },
          { role: "assistant", content: "two" },
        ],
      }),
      "utf8",
    )

    const result = runCacheCheck([before, after])
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toContain("json-tail")
  })

  it("classifies mutated history messages as rewrite (exit 1)", () => {
    const dir = makeTempDir()
    const before = join(dir, "before.json")
    const after = join(dir, "after.json")
    writeFileSync(
      before,
      JSON.stringify({ messages: [{ role: "user", content: "original" }] }),
      "utf8",
    )
    writeFileSync(
      after,
      JSON.stringify({ messages: [{ role: "user", content: "rewritten" }] }),
      "utf8",
    )

    const result = runCacheCheck([before, after])
    expect(result.status).toBe(1)
    expect(result.stdout.trim()).toContain("rewrite")
  })

  it("exits non-zero with usage message when required file arguments are missing", () => {
    const result = runCacheCheck([])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("用法:")
  })

  it("classifies changed system, tools, or model as rewrite (exit 1)", () => {
    const dir = makeTempDir()
    const before = join(dir, "before.json")
    const after = join(dir, "after.json")
    const base = { model: "m1", system: "sys1", tools: ["t1"], messages: [{ role: "user", content: "hi" }] }

    for (const [label, mutated] of [
      ["system", { ...base, system: "sys2" }],
      ["tools", { ...base, tools: ["t2"] }],
      ["model", { ...base, model: "m2" }],
    ] as const) {
      writeFileSync(before, JSON.stringify(base), "utf8")
      writeFileSync(after, JSON.stringify(mutated), "utf8")
      const result = runCacheCheck([before, after])
      expect(result.status, `expected exit 1 for ${label} change`).toBe(1)
      expect(result.stdout.trim()).toContain("rewrite")
    }
  })
})
