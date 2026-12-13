/**
 * 计费守护双槽 TUI 测试：宽屏侧栏全卡、窄宽自动回退页脚、30 列极窄 CJK 截断、
 * 固定摆放（sidebar/footer/both）、开关关闭、模型切换缓存丢失警告。
 *
 * 输入：假 TUI 上下文（统计 RPC、缓存样本、当前模型信号）+ 渲染宽度。
 * 输出：`testRender` 帧文本与行级断言结果。
 * 预期：120 列 auto 只出侧栏卡；50 列 auto 只出页脚条；30 列时页脚按显示列宽
 *       截断、每行不超过终端宽度、双宽字符不被半截（CJK 文本完整落在格子上）；
 *       切换模型后出现缓存丢失警告；关开关两处都不出。
 */

import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSignal, type Accessor } from "solid-js"

// 隔离用户规则文件：空目录读不到 billing-rules.json，组件回退内置规则。
process.env["OPENCODE_CONFIG_DIR"] = mkdtempSync(join(tmpdir(), "billing-tui-"))

import { resolveMessages } from "../src/i18n/index.ts"
import type { CacheSample } from "../src/shared/cache.ts"
import { displayWidth, truncateDisplayWidth } from "../src/shared/display-width.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import type { ContextStats } from "../src/shared/stats.ts"
import { BillingFooter, BillingPanel } from "../src/tui/panel/billing.tsx"

const copy = resolveMessages("zh")

type FakeModel = { readonly providerID: string; readonly modelID: string }

/** 输入：无；输出：计费组件需要的最小主题。 */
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

/** 输入：总估算 token；输出：一份统计对象（estimatedTotal 为悬崖判定口径）。 */
function fakeStats(estimatedTotal: number): ContextStats {
  return {
    system: 100,
    tools: 50,
    tool: 0,
    text: estimatedTotal,
    recent: 0,
    summaries: 0,
    media: 0,
    estimatedTotal,
    at: 1,
  }
}

/** 输入：假上下文参数；输出：带统计/缓存 RPC 替身的 TUI 上下文。 */
function fakeContext(input: {
  readonly width: number
  readonly estimatedTotal: number
  readonly samples: readonly CacheSample[]
  readonly model: Accessor<FakeModel | undefined>
}): Context {
  const stats = fakeStats(input.estimatedTotal)
  return {
    theme: fakeTheme(),
    renderer: { height: 40, width: input.width },
    location: { directory: "/work" },
    ui: {
      router: { current: () => ({ type: "session", sessionID: "ses_a" }) },
      model: { current: () => input.model() },
      dialog: { show: () => {}, set: () => {}, clear: () => {} },
    },
    data: {
      on: () => () => {},
    },
    client: {
      session: { get: () => Promise.resolve({ metadata: {} }) },
      rpc: () => ({
        statsGet: () => Promise.resolve({ stats }),
        cacheHistoryGet: () => Promise.resolve({ samples: input.samples, drops: [] }),
        blocksGet: () => Promise.resolve({ blocks: [] }),
      }),
    },
  } as unknown as Context
}

/** 输入：帧文本 + 子串；输出：子串出现次数。 */
function occurrences(frame: string, text: string): number {
  return frame.split(text).length - 1
}

/**
 * 输入：组件参数；输出：同挂侧栏卡 + 页脚条的测试根组件。
 * 两个槽都挂载才能验证 auto 决议（宽屏页脚让位、窄屏侧栏让位）。
 */
function Fixture(props: {
  readonly initial?: Partial<Settings>
  readonly width: number
  readonly estimatedTotal: number
  readonly samples: readonly CacheSample[]
  readonly model: Accessor<FakeModel | undefined>
}) {
  const [settings, setSettings] = createSignal<Settings>({
    ...DEFAULT_SETTINGS,
    locale: "zh",
    showCacheChart: true,
    ...props.initial,
  })
  const updateSettings = async (mutation: (draft: Settings) => void): Promise<void> => {
    setSettings((previous) => {
      const draft = { ...previous }
      mutation(draft)
      return draft
    })
  }
  const context = fakeContext(props)
  return (
    <box flexDirection="column">
      <BillingPanel context={context} sessionID="ses_a" settings={settings()} updateSettings={updateSettings} />
      <BillingFooter context={context} sessionID={undefined} settings={settings()} updateSettings={updateSettings} />
    </box>
  )
}

/** 输入：无；输出：一条 100 秒前写入、已缓存了内容的样本（TTL 剩约 200 秒）。 */
function recentSample(): CacheSample[] {
  return [
    {
      messageID: "m1",
      at: Date.now() - 100_000,
      input: 10_000,
      output: 100,
      cached: 5_000,
      hitRate: 50,
    },
  ]
}

const approaching = copy.billing.cliffApproaching("190k", "200k")

describe("BillingGuard", () => {
  test("宽屏 auto：侧栏全卡显示标题、悬崖与缓存剩余，页脚让位", async () => {
    const [model] = createSignal<FakeModel | undefined>({ providerID: "anthropic", modelID: "claude-test" })
    const app = await testRender(
      () => <Fixture width={120} estimatedTotal={190_000} samples={recentSample()} model={model} />,
      { width: 120, height: 24 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(approaching))
      expect(frame).toContain(copy.billing.title)
      expect(occurrences(frame, copy.billing.title)).toBe(1)
      expect(frame).toContain("缓存剩余")
    } finally {
      app.renderer.destroy()
    }
  })

  test("50 列 auto：侧栏让位，页脚条显示最严重状态", async () => {
    const [model] = createSignal<FakeModel | undefined>({ providerID: "anthropic", modelID: "claude-test" })
    const app = await testRender(
      () => <Fixture width={50} estimatedTotal={190_000} samples={[]} model={model} />,
      { width: 50, height: 24 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(approaching))
      expect(frame).not.toContain(copy.billing.title)
      expect(occurrences(frame, approaching)).toBe(1)
      for (const line of frame.split("\n")) {
        expect(displayWidth(line)).toBeLessThanOrEqual(50)
      }
    } finally {
      app.renderer.destroy()
    }
  })

  test("20 列 micro：CJK 文本按显示列宽截断、每行不超宽、整句不出现半截字", async () => {
    const [model] = createSignal<FakeModel | undefined>({ providerID: "anthropic", modelID: "claude-test" })
    const app = await testRender(
      () => <Fixture width={20} estimatedTotal={190_000} samples={[]} model={model} />,
      { width: 20, height: 24 },
    )
    app.renderer.start()
    try {
      // 警告全句显示宽 22 列；20 列终端可用宽 18，必须在字符边界处截断加省略号。
      const expected = truncateDisplayWidth(approaching, 18)
      const frame = await app.waitForFrame((value) => value.includes(expected))
      expect(frame).not.toContain(approaching)
      expect(frame).not.toContain(copy.billing.title)
      for (const line of frame.split("\n")) {
        expect(displayWidth(line)).toBeLessThanOrEqual(20)
      }
    } finally {
      app.renderer.destroy()
    }
  })

  test("固定摆放 sidebar：50 列也能看侧栏，页脚不出", async () => {
    const [model] = createSignal<FakeModel | undefined>({ providerID: "anthropic", modelID: "claude-test" })
    const app = await testRender(
      () => (
        <Fixture
          width={50}
          estimatedTotal={190_000}
          samples={[]}
          model={model}
          initial={{ billingGuardPlacement: "sidebar" }}
        />
      ),
      { width: 50, height: 24 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(copy.billing.title))
      expect(frame).toContain(approaching)
      expect(occurrences(frame, approaching)).toBe(1)
    } finally {
      app.renderer.destroy()
    }
  })

  test("固定摆放 footer：120 列也不出侧栏卡", async () => {
    const [model] = createSignal<FakeModel | undefined>({ providerID: "anthropic", modelID: "claude-test" })
    const app = await testRender(
      () => (
        <Fixture
          width={120}
          estimatedTotal={190_000}
          samples={[]}
          model={model}
          initial={{ billingGuardPlacement: "footer" }}
        />
      ),
      { width: 120, height: 24 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(approaching))
      expect(frame).not.toContain(copy.billing.title)
      expect(occurrences(frame, approaching)).toBe(1)
    } finally {
      app.renderer.destroy()
    }
  })

  test("固定摆放 both：两处都出同一状态", async () => {
    const [model] = createSignal<FakeModel | undefined>({ providerID: "anthropic", modelID: "claude-test" })
    const app = await testRender(
      () => (
        <Fixture
          width={120}
          estimatedTotal={190_000}
          samples={[]}
          model={model}
          initial={{ billingGuardPlacement: "both" }}
        />
      ),
      { width: 120, height: 24 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(approaching))
      expect(occurrences(frame, copy.billing.title)).toBe(1)
      expect(occurrences(frame, approaching)).toBe(2)
    } finally {
      app.renderer.destroy()
    }
  })

  test("关闭开关：两处都不出任何计费行", async () => {
    const [model] = createSignal<FakeModel | undefined>({ providerID: "anthropic", modelID: "claude-test" })
    const app = await testRender(
      () => (
        <Fixture
          width={120}
          estimatedTotal={190_000}
          samples={recentSample()}
          model={model}
          initial={{ billingGuardEnabled: false }}
        />
      ),
      { width: 120, height: 24 },
    )
    app.renderer.start()
    try {
      // 关开关时没有任何目标行可等；给足挂载与 RPC 落地的时间后断言全帧缺席。
      await new Promise((resolve) => setTimeout(resolve, 300))
      const frame = app.captureCharFrame()
      expect(frame).not.toContain(copy.billing.title)
      expect(frame).not.toContain(approaching)
      expect(frame).not.toContain("缓存剩余")
    } finally {
      app.renderer.destroy()
    }
  })

  test("切换模型后出现缓存丢失警告", async () => {
    const [model, setModel] = createSignal<FakeModel | undefined>({
      providerID: "anthropic",
      modelID: "claude-test",
    })
    const app = await testRender(
      () => <Fixture width={120} estimatedTotal={10_000} samples={recentSample()} model={model} />,
      { width: 120, height: 24 },
    )
    app.renderer.start()
    try {
      const okText = copy.billing.cliffOk("Claude", "10k", "200k")
      await app.waitForFrame((value) => value.includes(okText))
      setModel({ providerID: "openai", modelID: "gpt-5" })
      const frame = await app.waitForFrame((value) => value.includes(copy.billing.modelSwitched))
      expect(frame).toContain(copy.billing.modelSwitched)
    } finally {
      app.renderer.destroy()
    }
  })
})
