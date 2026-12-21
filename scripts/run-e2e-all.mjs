#!/usr/bin/env bun
/**
 * Concurrent runner for all real-OpenCode E2E scripts with a pass/fail summary.
 * Usage:
 *   OPENCODE_BIN=/path/to/opencode bun scripts/run-e2e-all.mjs
 *   E2E_CONCURRENCY=1 OPENCODE_BIN=/path/to/opencode bun scripts/run-e2e-all.mjs
 */

const SCRIPTS = [
  "scripts/e2e-nudge.mjs",
  "scripts/e2e-settings-sync.mjs",
  "scripts/e2e-tool-loop.mjs",
  "scripts/e2e-local-model.mjs",
  "scripts/e2e-native-compaction.mjs",
  "scripts/e2e-block-edit.mjs",
  "scripts/e2e-compaction-progress.mjs",
  "scripts/e2e-drops-click.mjs",
  "scripts/e2e-tui.mjs",
  "scripts/e2e-update.mjs",
  "scripts/e2e-interactive-all.mjs",
]

const rawConcurrency = Number(process.env["E2E_CONCURRENCY"] ?? "4")
const concurrency = Math.max(
  1,
  Math.min(SCRIPTS.length, Number.isFinite(rawConcurrency) && rawConcurrency >= 1 ? Math.floor(rawConcurrency) : 4),
)
const verbose = process.env["E2E_VERBOSE"] === "1"

const wallStart = Date.now()
const results = new Array(SCRIPTS.length)
let nextIndex = 0

async function runOne(index) {
  const script = SCRIPTS[index]
  const started = Date.now()
  if (concurrency === 1) {
    console.log(`\n=== RUN ${script} ===`)
    const proc = Bun.spawn(["bun", script], {
      stdio: ["inherit", "inherit", "inherit"],
      env: process.env,
    })
    const exitCode = await proc.exited
    const durationMs = Date.now() - started
    results[index] = { script, ok: exitCode === 0, exitCode, durationMs }
    console.log(`=== ${exitCode === 0 ? "PASS" : "FAIL"} ${script} (${(durationMs / 1000).toFixed(1)}s) ===`)
    return
  }

  const proc = Bun.spawn(["bun", script], {
    stdout: "pipe",
    stderr: "pipe",
    env: process.env,
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const durationMs = Date.now() - started
  const ok = exitCode === 0
  results[index] = { script, ok, exitCode, durationMs }
  console.log(`${ok ? "PASS" : "FAIL"}  ${script} (${(durationMs / 1000).toFixed(1)}s)`)
  if (!ok || verbose) {
    if (stdout.trim().length > 0) process.stdout.write(stdout)
    if (stderr.trim().length > 0) process.stderr.write(stderr)
  }
}

console.log(`Running ${String(SCRIPTS.length)} E2E scripts (concurrency=${String(concurrency)})...`)
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (nextIndex < SCRIPTS.length) {
      const idx = nextIndex
      nextIndex += 1
      await runOne(idx)
    }
  }),
)

const wallMs = Date.now() - wallStart
console.log("\n=== E2E SUMMARY ===")
let failed = 0
for (const r of results) {
  if (!r.ok) failed += 1
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.script}  (${(r.durationMs / 1000).toFixed(1)}s, exit=${String(r.exitCode)})`)
}
console.log(
  `Total: ${String(results.length)} | Passed: ${String(results.length - failed)} | Failed: ${String(failed)} | Wall: ${(wallMs / 1000).toFixed(1)}s`,
)
if (failed > 0) process.exit(1)
