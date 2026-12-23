import {mkdirSync, mkdtempSync, writeFileSync, rmSync} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { Schema } from "effect"
import { afterEach, describe, expect, it } from "vitest"

import { resetInflightRegistryForTest } from "../src/compression/inflight.ts"
import type { SummaryFields, SummaryInput } from "../src/compression/schema.ts"
import { DEFAULT_SERVER_SETTINGS } from "../src/compression/settings.ts"
import { saveState, type StorageLike } from "../src/compression/state.ts"
import { registerCompressTool, type CompressToolHandle } from "../src/compression/tool.ts"
import { registerSearchContextTool } from "../src/compression/search-context-tool.ts"
import type { SummaryFormat } from "../src/shared/settings.ts"
import { CONFIG_FILE } from "../src/shared/config-paths.ts"


const trackedTempDirs: string[] = []
function trackTempDir(dir: string): string {
  trackedTempDirs.push(dir)
  return dir
}
afterEach(() => {
  resetInflightRegistryForTest()
  while (trackedTempDirs.length > 0) {
    const dir = trackedTempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})
/** 测试 storage 对应的临时 JSONC 目录。 */
const configDirectories = new WeakMap<StorageLike, string>()

/** 输入：无；输出：内存 storage 替身，并记录读取过的 key。预期：settings 落成临时 JSONC 文件。 */
function createStorage(): StorageLike & { readonly reads: string[] } {
  const data = new Map<string, unknown>()
  const reads: string[] = []
  const directory = trackTempDir(mkdtempSync(join(tmpdir(), "cc-settings-")))
  const storage: StorageLike & { readonly reads: string[] } = {
    reads,
    get(key) {
      reads.push(key)
      return Promise.resolve(data.get(key) as Schema.Json | undefined)
    },
    set(key, value) {
      if (key === "settings") {
        const opencode = join(directory, ".opencode")
        mkdirSync(opencode, { recursive: true })
        writeFileSync(join(opencode, CONFIG_FILE), JSON.stringify(value), "utf8")
        return Promise.resolve()
      }
      data.set(key, value)
      return Promise.resolve()
    },
    remove(key) {
      data.delete(key)
      return Promise.resolve()
    },
  }
  configDirectories.set(storage, directory)
  return storage
}

/** 输入：无；输出：满足最小长度的摘要。 */
function summary(): SummaryFields {
  return {
    title: "tool test",
    goal: "x".repeat(260),
    constraints: [],
    decisions: [],
    open_items: [],
    files: [],
    facts: [],
    progress: { completed: [], active: [], blocked: [] },
  }
}

type ToolExecute = (
  input: SummaryInput,
  toolCtx: { sessionID: string },
) => Promise<{ output: { block?: string; status: string; error?: string }; content: string }>

type DecompressExecute = (
  input: { block: string; full: boolean },
  toolCtx: { sessionID: string },
) => Promise<{
  output: { inline?: string; path?: string; tokens?: number; error?: string }
  content: string
}>

/** 宿主传给 transform 的工具定义；只取本测试关心的字段。 */
interface CapturedTool {
  readonly description: string
  readonly input: unknown
  readonly execute: ToolExecute
}

/** 输入：schema + 值；输出：能否解码成功；预期：必填字段缺失时报错，多余字段默认忽略。 */
function decodes(schema: unknown, value: unknown): boolean {
  try {
    Schema.decodeUnknownSync(schema as never)(value)
    return true
  } catch {
    return false
  }
}

/**
 * 输入：storage + 可选摘要格式。
 * 输出：捕获的 execute、工具定义读取器、注册句柄。
 * 预期：transform 替身会在 reload 时重跑回调，用来验证 setFormat 真的换了工具。
 */
async function setup(input: {
  storage: StorageLike & { readonly reads: string[] }
  format?: SummaryFormat
}): Promise<{
  execute: ToolExecute
  reads: string[]
  handle: CompressToolHandle
  tool: () => CapturedTool
  reloads: () => number
}> {
  const captured: { current?: CapturedTool } = {}
  let render: (() => void) | undefined
  let reloadCount = 0
  const ctx = {
    storage: input.storage,
    location: { directory: configDirectories.get(input.storage) ?? tmpdir() },
    session: {
      get: () => Promise.resolve({ model: { providerID: "fake", id: "model" } }),
      compact: () => Promise.resolve(),
      context: () =>
        Promise.resolve([
          { type: "user", id: "m1", text: "a".repeat(6_000) },
          { type: "user", id: "m2", text: "continue" },
        ]),
    },
    tool: {
      transform: (fn: (editor: { add: (tool: CapturedTool) => void }) => void) => {
        render = () => {
          fn({ add: (tool) => (captured.current = tool) })
        }
        render()
        return Promise.resolve({ dispose: () => Promise.resolve() })
      },
      reload: () => {
        reloadCount += 1
        render?.()
        return Promise.resolve()
      },
    },
  } as unknown as Plugin.Context
  await saveState(input.storage, "ses_a", {
    blocks: [],
    attempts: 0,
  })
  if (input.format !== undefined) {
    await input.storage.set("settings", { ...DEFAULT_SERVER_SETTINGS, summaryFormat: input.format })
  }
  const handle = await registerCompressTool(ctx)
  const tool = (): CapturedTool => {
    const current = captured.current
    if (current === undefined) throw new Error("compress tool was not registered")
    return current
  }
  return { execute: tool().execute, reads: input.storage.reads, handle, tool, reloads: () => reloadCount }
}

/** 输入：storage；输出：decompress 工具的 execute；预期：捕获 transform 注册的定义。 */
async function setupDecompress(storage: StorageLike): Promise<DecompressExecute> {
  let execute: DecompressExecute | undefined
  const ctx = {
    storage,
    location: { directory: configDirectories.get(storage) ?? tmpdir() },
    session: {
      // 默认主会话，属于本实例目录。
      get: () => Promise.resolve({ location: { directory: configDirectories.get(storage) ?? tmpdir() } }),
    },
    tool: {
      transform: (fn: (editor: { add: (tool: { execute: DecompressExecute }) => void }) => void) => {
        fn({ add: (tool) => (execute = tool.execute) })
        return Promise.resolve({ dispose: () => Promise.resolve() })
      },
    },
  } as unknown as Plugin.Context
  await registerSearchContextTool(ctx)
  if (execute === undefined) throw new Error("decompress tool was not registered")
  return execute
}

describe("compress tool", () => {
  it("按会话模型窗口算摘要上限，而不是全局 window:last", async () => {
    const storage = createStorage()
    await storage.set("window:fake/model", 100_000)
    await storage.set("window:last", 50_000)
    const { execute, reads } = await setup({ storage })
    const result = await execute(summary(), { sessionID: "ses_a" })
    expect(result.output.status).toBe("queued")
    expect(reads).toContain("window:fake/model")
    expect(reads).not.toContain("window:last")
  })

  it("允许省略可选字段，只给 goal", async () => {
    const storage = createStorage()
    await storage.set("window:fake/model", 100_000)
    const { execute } = await setup({ storage })
    const result = await execute({ goal: "x".repeat(260) }, { sessionID: "ses_a" })
    expect(result.output.status).toBe("queued")
  })

  it("存储里的旧 terminal 字段不再阻止压缩", async () => {
    const storage = createStorage()
    await storage.set("window:fake/model", 100_000)
    // 旧版本写入的 terminal 已不再读取：工具照常入队。
    await saveState(storage, "ses_a", { blocks: [], attempts: 0 })
    const { execute } = await setup({ storage })
    const result = await execute(summary(), { sessionID: "ses_a" })
    expect(result.output.status).toBe("queued")
  })
})

describe("decompress tool", () => {
  it("失败时 output 带 error，不返回空壳", async () => {
    const storage = createStorage()
    const execute = await setupDecompress(storage)
    const result = await execute({ block: "b999", full: false }, { sessionID: "ses_a" })
    expect(result.output.error).toContain("b999")
    expect(result.output.inline).toBeUndefined()
    expect(result.content).toContain("ERROR:")
  })

  it("工具关闭时 output 也带 error", async () => {
    const storage = createStorage()
    await storage.set("settings", { ...DEFAULT_SERVER_SETTINGS, enableSearchContextTool: false })
    const execute = await setupDecompress(storage)
    const result = await execute({ block: "b1", full: false }, { sessionID: "ses_a" })
    expect(result.output.error).toContain("disabled")
    expect(result.output.inline).toBeUndefined()
  })
})

describe("compress 工具随摘要格式变化", () => {
  it("默认 markdown：只讲 markdown 写法，参数只收 markdown", async () => {
    const storage = createStorage()
    await storage.set("window:fake/model", 100_000)
    const { tool } = await setup({ storage })
    const current = tool()
    expect(current.description).toContain("Return ONLY markdown")
    expect(current.description).not.toContain("Return ONLY Babel text")
    expect(current.description).not.toContain('"goal": "required')
    expect(decodes(current.input, { markdown: "# t\n## Goal\nx" })).toBe(true)
    expect(decodes(current.input, { goal: "x" })).toBe(false)
  })

  it("json：只讲 JSON 形状，参数要求 goal", async () => {
    const storage = createStorage()
    await storage.set("window:fake/model", 100_000)
    const { tool } = await setup({ storage, format: "json" })
    const current = tool()
    expect(current.description).toContain('"goal": "required')
    expect(current.description).not.toContain("Return ONLY markdown")
    expect(current.description).not.toContain("Return ONLY Babel text")
    expect(decodes(current.input, { goal: "x" })).toBe(true)
    expect(decodes(current.input, {})).toBe(false)
    expect(decodes(current.input, { markdown: "# t" })).toBe(false)
  })

  it("babel：只讲 T/G 首行，参数要求 babel", async () => {
    const storage = createStorage()
    await storage.set("window:fake/model", 100_000)
    const { tool } = await setup({ storage, format: "babel" })
    const current = tool()
    expect(current.description).toContain("Return ONLY Babel text")
    expect(current.description).toContain("T=<short title>|G=<one-line goal>")
    expect(current.description).not.toContain("Return ONLY markdown")
    expect(current.description).not.toContain('"goal": "required')
    expect(decodes(current.input, { babel: "T=t|G=g" })).toBe(true)
    expect(decodes(current.input, { markdown: "# t" })).toBe(false)
  })

  it("setFormat 后描述与参数立刻切换", async () => {
    const storage = createStorage()
    await storage.set("window:fake/model", 100_000)
    const { tool, handle } = await setup({ storage })
    expect(tool().description).toContain("Return ONLY markdown")
    await handle.setFormat("babel")
    expect(tool().description).toContain("Return ONLY Babel text")
    expect(decodes(tool().input, { babel: "T=t|G=g" })).toBe(true)
    expect(decodes(tool().input, { markdown: "# t" })).toBe(false)
  })

  it("setFormat 传入相同格式时不 reload 工具表", async () => {
    const storage = createStorage()
    await storage.set("window:fake/model", 100_000)
    const { handle, reloads } = await setup({ storage })
    const before = reloads()

    await handle.setFormat("markdown")
    expect(reloads()).toBe(before)

    await handle.setFormat("babel")
    expect(reloads()).toBe(before + 1)

    await handle.setFormat("babel")
    expect(reloads()).toBe(before + 1)
  })
})
