import { describe, expect, it } from "vitest"

import {
  addAppendedText,
  BUCKET_NAMES,
  bucketize,
  clearTokenCaches,
  contentCategories,
  countText,
  DEFAULT_BUCKET_COEFS,
  emptyBuckets,
  estimateBuckets,
  estimateCategories,
  estimateContext,
  estimateHardCeiling,
  hardCeilingFromBytes,
  MESSAGE_OVERHEAD_TOKENS,
  priceBuckets,
  priceText,
  tokenBucketCacheStats,
  TOOL_OVERHEAD_TOKENS,
  totalCategories,
  utf8ByteLength,
  type MessageLike,
} from "../src/shared/tokens.ts"

/** 输入：多段文本；输出：先合并桶计数再折算的 token 数（与一次扫描的估算口径一致）。 */
function combinedPrice(...texts: readonly string[]): number {
  const total = emptyBuckets()
  for (const text of texts) {
    const buckets = bucketize(text)
    for (const name of BUCKET_NAMES) total[name] += buckets[name]
  }
  return priceBuckets(total)
}

describe("utf8ByteLength / 硬顶", () => {
  it("按码点计 UTF-8 字节：ASCII 1、CJK/带音标 2-3、astral 4、孤代理 3", () => {
    expect(utf8ByteLength("")).toBe(0)
    expect(utf8ByteLength("abc")).toBe(3)
    expect(utf8ByteLength("你好")).toBe(6)
    expect(utf8ByteLength("é")).toBe(2)
    expect(utf8ByteLength("😀")).toBe(4)
    expect(utf8ByteLength("\ud800")).toBe(3)
    expect(utf8ByteLength("a".repeat(1000))).toBe(1000)
  })

  it("hardCeilingFromBytes = 字节 + 消息开销 + 工具开销 + 媒体", () => {
    expect(hardCeilingFromBytes(100, 2, 1, 50)).toBe(100 + 2 * MESSAGE_OVERHEAD_TOKENS + TOOL_OVERHEAD_TOKENS + 50)
    expect(hardCeilingFromBytes(0, 0, 0, 0)).toBe(0)
  })

  it("estimateHardCeiling 与 estimateContext 同口径且不低于分类合计", () => {
    const input = {
      system: [{ type: "text", text: "abcd" }],
      tools: { read: { description: "abcd", input: {} } },
      messages: [{ content: [{ type: "text", text: "你好世界" }] }],
    }
    const ceiling = estimateHardCeiling(input)
    const measured = estimateContext(input)
    expect(measured.hardCeiling).toBe(ceiling)
    expect(ceiling).toBeGreaterThanOrEqual(totalCategories(measured.categories))
    // system 4B + tool 文本 "readabcd{}" 10B + message 12B = 26B；框架=(1 system+1 msg)*16+1*32
    expect(ceiling).toBe(26 + 2 * MESSAGE_OVERHEAD_TOKENS + TOOL_OVERHEAD_TOKENS)
  })

  it("追加文本同步抬高硬顶", () => {
    const base = estimateContext({ system: [], tools: {}, messages: [] })
    const appended = addAppendedText(base, "你好")
    expect(appended.hardCeiling).toBe(base.hardCeiling + 6 + MESSAGE_OVERHEAD_TOKENS)
  })
})

describe("countText", () => {
  it("ASCII 按 4 字符向上取整；CJK 按 1:1", () => {
    expect(countText("")).toBe(0)
    expect(countText("abcde")).toBe(2)
    expect(countText("你好abcd")).toBe(3)
  })
})

describe("estimateCategories", () => {
  it("统计 system 与工具定义", () => {
    const result = estimateCategories({
      system: [{ type: "text", text: "abcd" }],
      tools: { read: { description: "abcd", input: {} } },
      messages: [],
    })
    expect(result.system).toBe(priceText("abcd"))
    expect(result.tools).toBe(priceText("readabcd{}"))
  })

  it("按内容分类：text / reasoning / tool / summaries / media", () => {
    const result = estimateCategories({
      system: [],
      tools: {},
      messages: [
        {
          content: [
            { type: "text", text: "abcd" },
            { type: "text", text: "```x```" },
            { type: "reasoning", text: "efgh" },
            { type: "tool-call", name: "tool", input: {} },
            { type: "tool-result", name: "tool", result: { type: "text", value: "abcdefgh" } },
            { type: "compaction", text: "abcd" },
            { type: "media", media: { source: { type: "base64", mediaType: "image/png" } } },
          ],
        },
      ],
    })
    expect(result.text).toBe(combinedPrice("abcd", "```x```", "efgh"))
    expect(result.tool).toBe(combinedPrice("tool{}", "abcdefgh"))
    expect(result.summaries).toBe(priceText("abcd"))
    expect(result.media).toBe(1_500)
  })

  it("media.info 的宽高用通用图片公式", () => {
    const result = estimateCategories({
      system: [],
      tools: {},
      messages: [
        {
          content: [
            {
              type: "media",
              media: {
                source: { type: "base64", mediaType: "image/png" },
                info: { width: 1000, height: 1000 },
              },
            },
          ],
        },
      ],
    })
    expect(result.media).toBe(1334)
  })

  it("tool-result 的 content 数组逐项计数", () => {
    const result = estimateCategories({
      system: [],
      tools: {},
      messages: [
        {
          content: [
            {
              type: "tool-result",
              name: "tool",
              result: {
                type: "content",
                value: [
                  { type: "text", text: "abcd" },
                  { type: "text", text: "efgh" },
                ],
              },
            },
          ],
        },
      ],
    })
    expect(result.tool).toBe(combinedPrice("abcd", "efgh"))
  })

  it("v2 tool part 的 state.input / state.content 都计入 tool", () => {
    const result = estimateCategories({
      system: [],
      tools: {},
      messages: [
        {
          text: "abcd",
          content: [
            {
              type: "tool",
              name: "shell",
              state: {
                input: "abcd",
                content: [{ type: "text", text: "efgh" }],
              },
            },
          ],
        },
      ],
    })
    expect(result.text).toBe(priceText("abcd"))
    expect(result.tool).toBe(combinedPrice("shellabcd", "efgh"))
  })

  it("checkpoint 的 summary 与 recent 分开计数", () => {
    const result = estimateCategories({
      system: [],
      tools: {},
      messages: [
        {
          content: [
            {
              type: "text",
              text: "<conversation-checkpoint>\n<summary>abcd</summary>\n<recent-context>abcdefgh</recent-context>\n</conversation-checkpoint>",
            },
          ],
        },
      ],
    })
    expect(result.summaries).toBe(priceText("abcd"))
    expect(result.recent).toBe(priceText("abcdefgh"))
  })

  it("多个 checkpoint 只取最新 recent，不累加", () => {
    const result = estimateCategories({
      system: [],
      tools: {},
      messages: [
        {
          content: [
            {
              type: "text",
              text: "<conversation-checkpoint>\n<summary>abcd</summary>\n<recent-context>aaaa</recent-context>\n</conversation-checkpoint>",
            },
            {
              type: "text",
              text: "<conversation-checkpoint>\n<summary>abcd</summary>\n<recent-context>abcdefgh</recent-context>\n</conversation-checkpoint>",
            },
          ],
        },
      ],
    })
    expect(result.summaries).toBe(combinedPrice("abcd", "abcd"))
    expect(result.recent).toBe(priceText("abcdefgh"))
  })

  it("未知 part 类型不计入任何分类", () => {
    const result = estimateCategories({
      system: [],
      tools: {},
      messages: [{ content: [{ type: "effort" }] }],
    })
    expect(result).toEqual({ system: 0, tools: 0, tool: 0, text: 0, recent: 0, summaries: 0, media: 0 })
  })
})

describe("contentCategories", () => {
  it("只汇总会增长的对话内容：工具定义 + 工具结果 + 文本 + 媒体", () => {
    const categories = {
      system: 12_000,
      tools: 5_300,
      tool: 35_000,
      text: 16_000,
      recent: 26_000,
      summaries: 61_000,
      media: 1_500,
    }
    // 系统提示词、最近保留区、摘要块都不算「新长出来的内容」。
    expect(contentCategories(categories)).toBe(5_300 + 35_000 + 16_000 + 1_500)
  })

  it("空估算返回 0", () => {
    expect(
      contentCategories({ system: 0, tools: 0, tool: 0, text: 0, recent: 0, summaries: 0, media: 0 }),
    ).toBe(0)
  })
})
describe("bucketize / priceBuckets", () => {
  it("把文本分进 13 个桶", () => {
    const b = bucketize("你好 world 123 => ok")
    expect(b.cjk).toBe(2)
    expect(b.word2 + b.word35).toBeGreaterThan(0)
    expect(b.num).toBe(1) // "123" 三位数字算一组
    expect(b.punctRun).toBe(1) // "=>" 是连续标点
    expect(b.asciiPunct).toBe(2)
    expect(b.ws).toBeGreaterThan(0)
  })

  it("CJK 标点并入 cjk，避免被算成零成本", () => {
    const b = bucketize("，。：")
    expect(b.cjk).toBe(3)
    expect(b.other).toBe(0)
  })

  it("驼峰边界单独计数", () => {
    expect(bucketize("parseConfig").camel).toBe(1)
    expect(bucketize("parseconfig").camel).toBe(0)
  })

  it("价格 = 桶计数 × 系数（向上取整）", () => {
    const counts = { ...emptyBuckets(), cjk: 100, latin: 1000 }
    expect(priceBuckets(counts, { ...DEFAULT_BUCKET_COEFS, cjk: 1, latin: 0.25 })).toBe(100 + 250)
    expect(priceBuckets(emptyBuckets())).toBe(0)
  })

  it("priceText 与 priceBuckets(bucketize) 一致，且只向上取整", () => {
    for (const text of ["", "hello world", "你好，世界", "a".repeat(500)]) {
      expect(priceText(text)).toBe(priceBuckets(bucketize(text)))
    }
  })
})

describe("estimateBuckets", () => {
  it("汇总 system / 工具定义 / 消息，可再折成 token 合计", () => {
    const input = {
      system: [{ type: "text", text: "系统提示" }],
      tools: { read: { description: "读文件" } },
      messages: [{ content: [{ type: "text", text: "你好世界" }] }],
    }
    const buckets = estimateBuckets(input)
    const categories = estimateCategories(input)
    const total =
      categories.system +
      categories.tools +
      categories.tool +
      categories.text +
      categories.recent +
      categories.summaries +
      categories.media
    // 媒体为 0 时，桶合计应约等于分类合计（分类各自四舍五入，允许个位差）。
    expect(Math.abs(priceBuckets(buckets) - total)).toBeLessThanOrEqual(7)
  })
})


describe("addAppendedText", () => {
  it("等价于把这段文本作为一条普通 user 消息重新全量估算", () => {
    const base = {
      system: [{ type: "text" as const, text: "You are a coding assistant.".repeat(20) }],
      tools: {
        read: { description: "Read a file from disk.", input: { type: "object", properties: {} } },
      },
      messages: [
        { role: "user" as const, content: [{ type: "text" as const, text: "请检查 src/a.ts 的缓存逻辑。" }] },
        {
          role: "assistant" as const,
          content: [{ type: "text" as const, text: "已定位到 prefix cache 相关代码。" }],
        },
      ],
    }
    const notice = "[context] 自动压缩提醒：上下文已接近预算，请尽快整理。".repeat(3)
    const full = estimateContext(base)
    const appended = estimateContext({
      ...base,
      messages: [...base.messages, { role: "user", content: [{ type: "text", text: notice }] }],
    })

    const delta = addAppendedText(full, notice)

    expect(delta.categories).toEqual(appended.categories)
    expect(delta.buckets).toEqual(appended.buckets)
  })

  it("不修改传入的测量结果", () => {
    const input = {
      system: [],
      tools: {},
      messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }],
    }
    const measured = estimateContext(input)
    const before = JSON.stringify(measured)
    addAppendedText(measured, "提醒")
    expect(JSON.stringify(measured)).toBe(before)
  })
})

describe("token 缓存等价性与有界性", () => {
  /**
   * 输入：无。
   * 输出：覆盖多轮、checkpoint、媒体、文件与工具定义的上下文。
   * 预期：两类 checkpoint 的 recent 只保留最新一份；媒体 token 走独立路径。
   */
  function cachedInput(): {
    system: { readonly type: "text"; readonly text: string }[]
    tools: Record<string, { readonly description: string; readonly input: unknown }>
    messages: MessageLike[]
  } {
    return {
      system: [{ type: "text", text: "You are a coding assistant. ".repeat(40) }],
      tools: {
        read_file: {
          description: "Read a file from disk with camelCase options.",
          input: { type: "object", properties: { filePath: { type: "string" } } },
        },
        grep: {
          description: "Search text in workspace.",
          input: { type: "object", properties: { pattern: { type: "string" } } },
        },
      },
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "第一轮：检查 src/a.ts 的前缀缓存逻辑。" }],
        },
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "先定位缓存键。" },
            { type: "text", text: "已定位到 prefix cache。" },
            { type: "tool-call", name: "read_file", input: { filePath: "src/a.ts" } },
            {
              type: "tool-result",
              name: "read_file",
              result: { content: [{ type: "text", text: 'export const CACHE_KEY = "k"' }] },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "<conversation-checkpoint>\n<summary>旧摘要内容</summary>\n<recent-context>旧最近上下文</recent-context>\n</conversation-checkpoint>",
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "media",
              media: {
                source: { type: "base64", mediaType: "image/png" },
                info: { width: 1000, height: 1000 },
              },
            },
          ],
        },
        {
          role: "assistant",
          content: [
            { type: "file", file: { mime: "image/jpeg", data: "aGVsbG8=" } },
            {
              type: "text",
              text: "<conversation-checkpoint>\n<summary>新摘要内容</summary>\n<recent-context>新最近上下文</recent-context>\n</conversation-checkpoint>",
            },
            { type: "compaction", text: "原生压缩摘要" },
          ],
        },
        {
          role: "assistant",
          text: "扁平文本消息",
          content: [
            {
              type: "tool",
              name: "shell",
              state: { input: "ls", content: [{ type: "text", text: "file.txt" }] },
            },
          ],
        },
      ],
    }
  }

  it("热缓存与冷扫描结果逐字段一致（多轮 + checkpoint + 媒体）", () => {
    const input = cachedInput()

    clearTokenCaches()
    const coldContext = estimateContext(input)
    clearTokenCaches()
    const coldCategories = estimateCategories(input)
    clearTokenCaches()
    const coldBuckets = estimateBuckets(input)

    clearTokenCaches()
    const firstWarm = estimateContext(input)
    const secondWarm = estimateContext(input)
    const warmCategories = estimateCategories(input)
    const warmBuckets = estimateBuckets(input)

    expect(firstWarm).toEqual(coldContext)
    expect(secondWarm).toEqual(coldContext)
    expect(warmCategories).toEqual(coldCategories)
    expect(warmBuckets).toEqual(coldBuckets)
    // 多个 checkpoint 只保留最新 recent：缓存不能把旧 recent 累加回来。
    expect(coldContext.categories.recent).toBe(priceText("新最近上下文"))
    expect(coldContext.categories.media).toBeGreaterThan(0)
    expect(tokenBucketCacheStats().hits).toBeGreaterThan(0)
  })

  it("追加消息与新增 checkpoint 后热缓存仍与冷扫描一致", () => {
    const input = cachedInput()
    const extended: {
      system: { readonly type: "text"; readonly text: string }[]
      tools: Record<string, { readonly description: string; readonly input: unknown }>
      messages: MessageLike[]
    } = {
      ...input,
      messages: [
        ...input.messages,
        { role: "user", content: [{ type: "text", text: "追加：继续检查窗口逻辑。" }] },
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "<conversation-checkpoint>\n<summary>追加摘要</summary>\n<recent-context>追加最近上下文</recent-context>\n</conversation-checkpoint>",
            },
          ],
        },
      ],
    }

    clearTokenCaches()
    const cold = estimateContext(extended)
    estimateContext(input)
    const hitsBefore = tokenBucketCacheStats().hits
    const warm = estimateContext(extended)
    expect(warm).toEqual(cold)
    expect(warm.categories.recent).toBe(priceText("追加最近上下文"))
    expect(tokenBucketCacheStats().hits).toBeGreaterThan(hitsBefore)
  })

  it("文本桶缓存按条目与字符数有界", () => {
    clearTokenCaches()
    bucketize("hot ".repeat(40))
    for (let i = 0; i < 2_000; i += 1) bucketize(`unique-${i.toString()}-word`)
    expect(tokenBucketCacheStats().entries).toBeLessThanOrEqual(1_024)

    const wide = "缓存".repeat(100_000)
    for (let i = 0; i < 30; i += 1) bucketize(`${i.toString()}${wide}`)
    expect(tokenBucketCacheStats().chars).toBeLessThanOrEqual(4_500_000)
  })
})
