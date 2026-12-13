import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal } from "solid-js"
import type { JSX } from "solid-js"

import type { SummaryBlock } from "../src/shared/blocks.ts"
import type { CacheSample } from "../src/shared/cache.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import { CachePanel, Panel, SummaryPanel } from "../src/tui/panel/panels.tsx"

/** 输入：无；输出：Panel 需要的最小主题。 */
function fakeTheme(): Context["theme"] {
  return {
    text: {
      base: "#ffffff",
      muted: "#888888",
      feedback: {
        success: { base: "#00ff00" },
        warning: { base: "#ffff00" },
        error: { base: "#ff0000" },
        info: { base: "#00aaff" },
      },
    },
    background: { raised: { high: "#222222" } },
  } as unknown as Context["theme"]
}

/** 输入：最后一条输入的 token；输出：10 条带 usage 的 assistant 消息。 */
function fakeMessages(input = 100) {
  return Array.from({ length: 10 }, (_, index) => ({
    type: "assistant",
    id: `m${index.toString()}`,
    model: { providerID: "fake", id: "model" },
    tokens: {
      input,
      output: 10,
      reasoning: 0,
      cache: { read: 90 - index, write: 0 },
    },
  }))
}

/** 输入：无；输出：10 条缓存样本，命中率 20..100。 */
function fakeSamples(): CacheSample[] {
  return Array.from({ length: 10 }, (_, index) => ({
    messageID: `m${index.toString()}`,
    at: index,
    input: 100,
    output: 10,
    cached: 10 + index * 10,
    hitRate: 10 + index * 10,
  }))
}

/** 输入：无；输出：一个 T1 和一个 T2 块。 */
function fakeBlocks(): SummaryBlock[] {
  return [
    {
      id: "b1",
      tier: 1,
      height: 1,
      format: "markdown",
      title: "first",
      at: 1,
      sourceTokens: 100,
      summaryTokens: 10,
      body: "## Goal\n\nBODY_MARKER",
    },
    {
      id: "b2",
      tier: 2,
      height: 2,
      format: "markdown",
      title: "merged",
      at: 2,
      sourceTokens: 20,
      summaryTokens: 5,
      sourceBlockIds: ["b1"],
      body: "## Goal\n\nMERGED_MARKER",
    },
  ]
}

let capturedDialog: (() => JSX.Element) | undefined
/** 面板发出的 RPC 调用；用于断言路由 location 是否随请求带上。 */
const rpcCalls: { method: string; options: unknown }[] = []

/** 输入：token 基数 + 可选终端宽度；输出：Panel 需要的最小上下文。 */
function fakeContext(input = 100, width?: number): Context {
  const samples = fakeSamples()
  const blocks = fakeBlocks()
  return {
    theme: fakeTheme(),
    renderer: width === undefined ? { height: 40 } : { height: 40, width },
    location: { directory: "/work" },
    ui: {
      dialog: {
        show: (render: () => JSX.Element) => {
          capturedDialog = render
        },
        set: () => {},
        clear: () => {
          capturedDialog = undefined
        },
      },
    },
    data: {
      session: {
        get: () => ({ location: {} }),
        message: { list: () => fakeMessages(input) },
      },
      location: { model: { list: () => [{ providerID: "fake", id: "model", limit: { context: 200_000 } }] } },
      on: () => () => {},
    },
    client: {
      session: {
        get: () =>
          Promise.resolve({
            metadata: {
              "compressed-context": {
                system: 100,
                tools: 50,
                tool: 30,
                text: 20,
                recent: 10,
                summaries: 5,
                media: 0,
                estimatedTotal: 215,
                at: 1,
              },
            },
          }),
      },
      rpc: () => ({
        cacheHistoryGet: (_input: unknown, options: unknown) => {
          rpcCalls.push({ method: "cacheHistoryGet", options })
          return Promise.resolve({ samples, drops: [] })
        },
        blocksGet: (_input: unknown, options: unknown) => {
          rpcCalls.push({ method: "blocksGet", options })
          return Promise.resolve({ blocks })
        },
      }),
    },
  } as unknown as Context
}

/** 输入：可选初始设置；输出：带可写 settings 的 Panel 根组件。 */
function Fixture(props: { readonly initial?: Partial<Settings>; readonly used?: number }) {
  const [settings, setSettings] = createSignal<Settings>({
    ...DEFAULT_SETTINGS,
    // 断言中文文案，不能依赖跑测试那台机器的系统语言。
    locale: "zh",
    showTimeline: true,
    showBlockTokens: true,
    // 多数用例断言日志行内容；默认关闭的行为由「缓存日志默认关闭」用例单独验证。
    showCacheLog: true,
    ...props.initial,
  })
  const updateSettings = async (mutation: (draft: Settings) => void): Promise<void> => {
    setSettings((previous) => {
      const draft = { ...previous }
      mutation(draft)
      return draft
    })
  }
  const context = fakeContext(props.used)
  return (
    <box gap={1}>
      <Panel
        context={context}
        sessionID="ses_a"
        settings={settings()}
        updateSettings={updateSettings}
      />
      <CachePanel
        context={context}
        sessionID="ses_a"
        settings={settings()}
        updateSettings={updateSettings}
      />
      <SummaryPanel
        context={context}
        sessionID="ses_a"
        settings={settings()}
        updateSettings={updateSettings}
      />
    </box>
  )
}

/** 输入：app + 文本；输出：该文本所在行号；找不到返回 -1。 */
function rowOf(app: Awaited<ReturnType<typeof testRender>>, text: string): number {
  return app.captureCharFrame().split("\n").findIndex((line) => line.includes(text))
}

describe("Panel", () => {
  test("渲染缓存折线、日志和摘要块", async () => {
    const app = await testRender(() => <Fixture initial={{ cacheLogExpanded: true }} />, {
      width: 42,
      height: 80,
    })
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes("缓存记录"))
      expect(frame).toContain("上下文构成")
      expect(frame).toMatch(/\n\s*\n[^\n]*缓存记录/)
      expect(frame).toMatch(/\n\s*\n[^\n]*摘要块/)
      expect(frame).toContain("缓存记录 (100.00%)")
      expect(frame).toContain("摘要块 (2)")
      expect(frame).toContain("折线图")
      expect(frame).toContain("100%")
      expect(frame).toContain("90%")
      expect(frame).toContain("0%")
      expect(frame).toContain("日志")
      expect(frame).toContain("输入")
      expect(frame).toContain("输出")
      expect(frame).toContain("缓存")
      expect(frame).toContain("命中")
      expect(frame).toContain("摘要块 (2)")
      expect(frame).toContain("[T1] {h1} b1 : first")
      expect(frame).toContain("[T2] {h2} b2 : merged")
      expect(frame).toContain("≈10")
      expect(frame).toContain("合并 #b1")
    } finally {
      app.renderer.destroy()
    }
  })

  test("点击折叠缓存区，再点击展开", async () => {
    const app = await testRender(() => <Fixture />, { width: 42, height: 80 })
    app.renderer.start()
    try {
      await app.waitForFrame((value) => value.includes("折线图"))
      await app.mockMouse.click(2, rowOf(app, "缓存记录"))
      await app.waitForFrame((value) => !value.includes("折线图"))
      await app.mockMouse.click(2, rowOf(app, "缓存记录"))
      await app.waitForFrame((value) => value.includes("折线图"))
    } finally {
      app.renderer.destroy()
    }
  })

  test("hover 显示浮动箭头，移出后消失", async () => {
    const app = await testRender(() => <Fixture />, { width: 42, height: 80 })
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes("[T1] {h1} b1 : first"))
      expect(frame).not.toContain("▸")
      const row = rowOf(app, "[T1] {h1} b1 : first")
      await app.mockMouse.moveTo(2, row)
      await app.waitForFrame((value) => value.includes("▸"))
      await app.mockMouse.moveTo(2, 0)
      await app.waitForFrame((value) => !value.includes("▸"))
    } finally {
      app.renderer.destroy()
    }
  })

  test("点击摘要块打开 markdown 弹窗", async () => {
    capturedDialog = undefined
    const app = await testRender(() => <Fixture />, { width: 42, height: 80 })
    app.renderer.start()
    try {
      await app.waitForFrame((value) => value.includes("[T1] {h1} b1 : first"))
      await app.mockMouse.click(2, rowOf(app, "[T1] {h1} b1 : first"))
      expect(capturedDialog).toBeDefined()
      const dialog = await testRender(capturedDialog!, { width: 50, height: 24 })
      dialog.renderer.start()
      try {
        const frame = await dialog.waitForFrame((value) => value.includes("BODY_MARKER"))
        expect(frame).toContain("[T1] {h1} b1 : first")
      } finally {
        dialog.renderer.destroy()
      }
    } finally {
      app.renderer.destroy()
    }
  })

  test("上下文构成使用真实 usage 计算百分比", async () => {
    const app = await testRender(
      () => <Fixture initial={{ models: { model: { contextLimit: 50_000 } } }} used={31_419} />,
      { width: 42, height: 40 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes("上下文构成"))
      expect(frame).toContain("上下文构成 (63%)")
    } finally {
      app.renderer.destroy()
    }
  })

  test("缓存日志默认关闭，打开开关后出现", async () => {
    // Fixture 默认开了 showCacheLog 供其它用例断言日志内容；这里显式关掉验证默认行为。
    const app = await testRender(() => <Fixture initial={{ showCacheLog: false }} />, { width: 42, height: 80 })
    app.renderer.start()
    try {
      // 默认 DEFAULT_SHOW_CACHE_LOG=false：整个日志分区不渲染。
      const frame = await app.waitForFrame((value) => value.includes("折线图"))
      expect(frame).not.toContain("日志")
      await app.mockMouse.click(2, rowOf(app, "缓存记录"))
      await app.waitForFrame((value) => !value.includes("折线图"))
    } finally {
      app.renderer.destroy()
    }
    const open = await testRender(() => <Fixture initial={{ showCacheLog: true }} />, {
      width: 42,
      height: 80,
    })
    open.renderer.start()
    try {
      const frame = await open.waitForFrame((value) => value.includes("日志"))
      expect(frame).toContain("日志")
    } finally {
      open.renderer.destroy()
    }
  })

  test("折叠上下文构成时缓存与摘要仍然可见", async () => {
    const app = await testRender(() => <Fixture initial={{ expanded: false }} />, {
      width: 42,
      height: 60,
    })
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes("上下文构成"))
      expect(frame).toContain("缓存记录")
      expect(frame).toContain("摘要块")
    } finally {
      app.renderer.destroy()
    }
  })

  test("关闭显示开关后隐藏缓存与摘要", async () => {
    const app = await testRender(
      () => (
        <Fixture
          initial={{ showCacheChart: false, showCacheLog: false, showSummaries: false }}
        />
      ),
      { width: 42, height: 80 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes("上下文构成"))
      expect(frame).not.toContain("缓存记录")
      expect(frame).not.toContain("折线图")
      expect(frame).not.toContain("摘要块")
    } finally {
      app.renderer.destroy()
    }
  })

  test("面板 RPC 带上 location，避免路由到 home 实例", async () => {
    rpcCalls.length = 0
    const app = await testRender(() => <Fixture initial={{ cacheLogExpanded: true }} />, {
      width: 42,
      height: 80,
    })
    app.renderer.start()
    try {
      await app.waitForFrame((value) => value.includes("缓存记录"))
      for (let attempt = 0; attempt < 100 && rpcCalls.length < 2; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(rpcCalls.map((call) => call.method).sort()).toContain("blocksGet")
      expect(rpcCalls.map((call) => call.method).sort()).toContain("cacheHistoryGet")
      for (const call of rpcCalls) {
        expect(call.options).toEqual({ location: { directory: "/work" } })
      }
    } finally {
      app.renderer.destroy()
    }
  })

  test("压缩或回退事件后立即刷新上下文构成与百分比", async () => {
    const listeners = new Map<string, Array<(event: { readonly data: unknown }) => void>>()
    const [messageList, setMessageList] = createSignal<Array<Record<string, unknown>>>([
      {
        type: "assistant",
        id: "m1",
        model: { providerID: "fake", id: "model" },
        tokens: { input: 45_000, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    ])
    let currentStats = {
      system: 1000,
      tools: 500,
      tool: 0,
      text: 43_500,
      recent: 0,
      summaries: 0,
      media: 0,
      estimatedTotal: 45_000,
      at: 1,
    }
    const base = fakeContext()
    const context = {
      ...base,
      data: {
        ...base.data,
        session: {
          ...base.data.session,
          message: { list: () => messageList() },
        },
        on: (type: string, handler: (event: { readonly data: unknown }) => void) => {
          const list = listeners.get(type) ?? []
          list.push(handler)
          listeners.set(type, list)
          return () => {}
        },
      },
      client: {
        session: {
          get: () => Promise.resolve({ metadata: { "compressed-context": currentStats } }),
        },
        rpc: () => ({
          statsGet: () => Promise.resolve({ stats: currentStats }),
          cacheHistoryGet: () => Promise.resolve({ samples: fakeSamples(), drops: [] }),
          blocksGet: () => Promise.resolve({ blocks: fakeBlocks() }),
        }),
      },
    } as unknown as Context

    const settings: Settings = {
      ...DEFAULT_SETTINGS,
      locale: "zh",
      models: { model: { contextLimit: 50_000 } },
    }
    const app = await testRender(
      () => (
        <Panel
          context={context}
          sessionID="ses_a"
          settings={settings}
          updateSettings={async () => {}}
        />
      ),
      { width: 42, height: 40 },
    )
    app.renderer.start()
    try {
      await app.waitForFrame((value) => value.includes("上下文构成 (90%)"))
      // 模拟压缩完成：messages 末尾新增 compaction，且 stats 更新为压缩后大小。
      currentStats = {
        system: 1000,
        tools: 500,
        tool: 0,
        text: 0,
        recent: 0,
        summaries: 3500,
        media: 0,
        estimatedTotal: 5000,
        at: 2,
      }
      setMessageList([
        ...messageList(),
        { type: "compaction", id: "c1", status: "completed", summary: "summary" },
      ])
      for (const handler of listeners.get("session.compaction.ended") ?? []) {
        handler({ data: { sessionID: "ses_a", reason: "manual" } })
      }
      const afterCompact = await app.waitForFrame(
        (value) => value.includes("上下文构成 (10%)") && value.includes("≈3.5k"),
      )
      expect(afterCompact).toContain("上下文构成 (10%)")
      expect(afterCompact).toContain("≈3.5k")

      // 模拟 session.metadata.updated 直接推送最新统计（例如块编辑或回退后）。
      for (const handler of listeners.get("session.metadata.updated") ?? []) {
        handler({
          data: {
            sessionID: "ses_a",
            metadata: {
              "compressed-context": {
                ...currentStats,
                summaries: 1500,
                estimatedTotal: 3000,
                at: 3,
              },
            },
          },
        })
      }
      const afterMeta = await app.waitForFrame(
        (value) => value.includes("上下文构成 (6%)") && value.includes("≈1.5k"),
      )
      expect(afterMeta).toContain("上下文构成 (6%)")
    } finally {
      app.renderer.destroy()
    }
  })

  test("窄面板时缓存折线宽度随终端收窄", async () => {
    const context = fakeContext(100, 30)
    const settings: Settings = { ...DEFAULT_SETTINGS, locale: "zh" }
    const app = await testRender(
      () => (
        <CachePanel context={context} sessionID="ses_a" settings={settings} updateSettings={async () => {}} />
      ),
      { width: 30, height: 40 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes("折线图"))
      const axis = frame.split("\n").find((line) => line.includes("0% └")) ?? ""
      // 修复前固定 28 列；30 列终端按 30-16=14 列画底部轴线。
      expect(axis.match(/─/g)?.length ?? 0).toBe(14)
    } finally {
      app.renderer.destroy()
    }
  })
})




