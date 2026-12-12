import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { readMergedConfig, removeConfigValues, writeConfigValues } from "../src/compression/config-file.ts"

const directories: string[] = []

/** 输入：无；输出：新的临时目录路径。预期：测试结束统一清理。 */
async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "cc-config-"))
  directories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe("config-file 末尾 NUL 自愈", () => {
  it("末尾带 NUL 的配置文件能正常解析，不再整层报错", async () => {
    const directory = await tempDirectory()
    const path = join(directory, "compressed-context.json")
    // 真实事故形态：合法 JSON 的 `}` 后被追加一个 NUL（UTF-16LE `}` = 7D 00）。
    await writeFile(path, `{\n  "triggerPercent": 80\n}\u0000`, "utf8")
    const result = await readMergedConfig([path])
    expect(result.errors).toEqual([])
    expect(result.values["triggerPercent"]).toBe(80)
  })

  it("末尾连续多个 NUL 也能自愈", async () => {
    const directory = await tempDirectory()
    const path = join(directory, "compressed-context.json")
    await writeFile(path, `{"triggerPercent": 90}\u0000\u0000\u0000`, "utf8")
    const result = await readMergedConfig([path])
    expect(result.errors).toEqual([])
    expect(result.values["triggerPercent"]).toBe(90)
  })

  it("对带 NUL 的文件写入后，磁盘上的 NUL 被永久清掉且注释保留", async () => {
    const directory = await tempDirectory()
    await mkdir(directory, { recursive: true })
    const path = join(directory, "compressed-context.json")
    // 注释 + NUL：写路径经过 readText → applyEdits → writeTextAtomic，应把 NUL 一并清掉。
    await writeFile(path, `{\n  // 用户注释\n  "triggerPercent": 80\n}\u0000`, "utf8")
    const result = await writeConfigValues(path, { triggerPercent: 70 })
    expect(result).toEqual({ ok: true })
    const text = await readFile(path, "utf8")
    expect(text.includes("\u0000")).toBe(false)
    expect(text).toContain("// 用户注释")
    expect(text).toContain("70")
    // 写完的文件必须能再次通过真实解析路径。
    const reread = await readMergedConfig([path])
    expect(reread.errors).toEqual([])
    expect(reread.values["triggerPercent"]).toBe(70)
    expect((await readdir(directory)).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })

  it("removeConfigValues 在带 NUL 的文件上也能工作", async () => {
    const directory = await tempDirectory()
    const path = join(directory, "compressed-context.json")
    await writeFile(path, `{\n  "triggerPercent": 80,\n  "stale": 1\n}\u0000`, "utf8")
    const result = await removeConfigValues(path, [["stale"]])
    expect(result).toEqual({ ok: true })
    const text = await readFile(path, "utf8")
    expect(text.includes("\u0000")).toBe(false)
    expect(text).not.toContain("stale")
  })
})
