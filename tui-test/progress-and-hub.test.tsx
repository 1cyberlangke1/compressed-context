import { testRender } from "@opentui/solid"
import { afterEach, describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal } from "solid-js"

import type { CompactionProgressPayload, MigrationProgressPayload, ProgressGroupPayload } from "../src/shared/rpc.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import { showMigrationNoticeDialog } from "../src/tui/migration-notice-dialog.ts"
import {
  comfortProgressRatio,
  CompactionProgressPanel,
  GroupedProgressPanel,
  formatCompactionTransition,
  MigrationProgressPanel,
  RainbowBarView,
  rainbowColorAt,
} from "../src/tui/panel/progress-panels.tsx"
import { truncateDisplay } from "../src/shared/display-width.ts"
import {
  getSidebarHub,
  registerSidebarItem,
  resetSidebarHubForTest,
  SIDEBAR_HUB_SYMBOL,
  SIDEBAR_PRIORITY,
  SidebarHubHost,
} from "../src/tui/sidebar-hub.tsx"

function fakeContext(width: number, onSelect?: (opts: unknown) => void): Context {
  return {
    renderer: { width, height: 30 },
    theme: {
      text: {
        base: "#ffffff",
        muted: "#888888",
        feedback: {
          success: { base: "#00ff00" },
          warning: { base: "#ffcc00" },
          error: { base: "#ff4444" },
          info: { base: "#38bdf8" },
        },
      },
      background: { base: "#000000", raised: { high: "#222222" } },
    },
    ui: {
      slot: () => () => undefined,
      dialog: {
        select: (opts: unknown) => {
          onSelect?.(opts)
          return Promise.resolve("ok")
        },
      },
      toast: { show: () => undefined },
    },
    client: {
      rpc: () => ({
        compactionProgressGet: () => Promise.resolve({}),
        migrationProgressGet: () => Promise.resolve({}),
        events: { on: () => () => undefined },
      }),
    },
  } as unknown as Context
}

afterEach(() => {
  resetSidebarHubForTest()
})

describe("炫彩渐近安慰进度条、迁移弹窗与跨插件侧栏交织渲染", () => {
  test("渐近安慰曲线先快后慢永不卡死 100%，阶段完成后瞬间跃进", () => {
    const base: CompactionProgressPayload = {
      sessionID: "ses_1",
      active: true,
      kind: "fold",
      fromTier: 0,
      toTier: 1,
      sourceCount: 12,
      stageIndex: 1,
      estimatedStages: 2,
      completedStages: 0,
      stageStartedAt: 1000,
      startedAt: 1000,
      updatedAt: 1000,
    }
    const r0 = comfortProgressRatio(base, 1000)
    const r2 = comfortProgressRatio(base, 3000)
    const r8 = comfortProgressRatio(base, 9000)
    const r60 = comfortProgressRatio(base, 61_000)
    // 先快后慢严格递增且不越过本段上限 (0.45)
    expect(r2).toBeGreaterThan(r0)
    expect(r8).toBeGreaterThan(r2)
    expect(r60).toBeGreaterThan(r8)
    expect(r60).toBeLessThanOrEqual(0.46)
    // 前 2 秒增速 > 后 6 秒增速
    expect(r2 - r0).toBeGreaterThan((r8 - r2) / 3)

    // 阶段 1 完成进入阶段 2：进度瞬间跃进到 > 50%！
    const stage2: CompactionProgressPayload = {
      ...base,
      kind: "merge",
      fromTier: 1,
      toTier: 2,
      sourceCount: 3,
      stageIndex: 2,
      completedStages: 1,
      stageStartedAt: 10_000,
    }
    const rStage2 = comfortProgressRatio(stage2, 10_500)
    expect(rStage2).toBeGreaterThan(0.5)
    expect(formatCompactionTransition(base, "原文")).toBe("原文→[T1]")
    expect(formatCompactionTransition(stage2, "原文")).toBe("[T1]×3→[T2]")
    expect(rainbowColorAt(0)).toMatch(/^#[0-9a-f]{6}$/i)
    expect(rainbowColorAt(0.5)).toMatch(/^#[0-9a-f]{6}$/i)
    expect(rainbowColorAt(1)).toBe(rainbowColorAt(0))

    // 单阶段长任务：20 秒时不应直接冲到 90% 卡死，30s → 120s 仍持续可见推进
    const single: CompactionProgressPayload = { ...base, estimatedStages: 1 }
    const s20 = comfortProgressRatio(single, 21_000)
    const s60 = comfortProgressRatio(single, 61_000)
    const s120 = comfortProgressRatio(single, 121_000)
    expect(s20).toBeLessThan(0.55)
    expect(s60).toBeGreaterThan(s20 + 0.15)
    expect(s120).toBeGreaterThan(s60 + 0.08)
    expect(s120).toBeLessThan(0.9)

    // NaN / non-finite guards
    expect(rainbowColorAt(Number.NaN)).toMatch(/^#[0-9a-f]{6}$/i)
    expect(rainbowColorAt(Number.POSITIVE_INFINITY)).toMatch(/^#[0-9a-f]{6}$/i)
    expect(rainbowColorAt(Number.NEGATIVE_INFINITY)).toMatch(/^#[0-9a-f]{6}$/i)
    const nanRatio = comfortProgressRatio(
      {
        ...base,
        completedStages: Number.NaN,
        estimatedStages: Number.NaN,
        stageStartedAt: Number.NaN,
      },
      Number.NaN,
    )
    expect(Number.isFinite(nanRatio)).toBe(true)
    expect(nanRatio).toBeGreaterThanOrEqual(0)
    expect(nanRatio).toBeLessThanOrEqual(1)
  })

  test("宽屏 (90列) 与手机 Termux 窄屏 (38列) 视觉渲染检查：交织顺序正确、不溢出不折行成一大坨", async () => {
    const settings: Settings = { ...DEFAULT_SETTINGS, locale: "zh", showCompactionProgress: true }
    const [compaction] = createSignal<CompactionProgressPayload | undefined>({
      sessionID: "ses_vis",
      active: true,
      kind: "merge",
      fromTier: 1,
      toTier: 2,
      sourceCount: 3,
      stageIndex: 2,
      estimatedStages: 3,
      completedStages: 1,
      stageStartedAt: Date.now() - 4000,
      startedAt: Date.now() - 10_000,
      updatedAt: Date.now(),
    })
    const [migration] = createSignal<MigrationProgressPayload | undefined>({
      active: true,
      total: 40,
      migrated: 18,
      failed: 0,
      startedAt: Date.now() - 5000,
      updatedAt: Date.now(),
      done: false,
    })

    for (const width of [90, 38]) {
      resetSidebarHubForTest()
      const ctx = fakeContext(width)
      // 模拟两插件卡片同时挂载并按优先级交织
      registerSidebarItem(ctx, {
        id: "cc:context",
        priority: SIDEBAR_PRIORITY.CONTEXT,
        render: () => <text>▼ 上下文占用 (72%)</text>,
      })
      registerSidebarItem(ctx, {
        id: "cc:compaction-progress",
        priority: SIDEBAR_PRIORITY.COMPACTION_PROGRESS,
        render: () => (
          <CompactionProgressPanel
            context={ctx}
            sessionID="ses_vis"
            settings={settings}
            overrideProgress={compaction}
          />
        ),
      })
      registerSidebarItem(ctx, {
        id: "cc:migration-progress",
        priority: SIDEBAR_PRIORITY.MIGRATION_PROGRESS,
        render: () => (
          <MigrationProgressPanel context={ctx} settings={settings} overrideProgress={migration} />
        ),
      })
      registerSidebarItem(ctx, {
        id: "toolkit:goal",
        priority: SIDEBAR_PRIORITY.GOAL,
        render: () => <text>▼ 目标: 完成侧栏重构</text>,
      })
      registerSidebarItem(ctx, {
        id: "cc:summary",
        priority: SIDEBAR_PRIORITY.SUMMARY,
        render: () => <text>▼ 摘要块 (3)</text>,
      })

      const hub = getSidebarHub()
      const { captureCharFrame, renderOnce, renderer } = await testRender(
        () => <SidebarHubHost hub={hub} sessionID="ses_vis" />,
        { width, height: 18 },
      )
      await renderOnce()
      const frame = captureCharFrame()
      // 输出真实渲染帧供人工肉眼审查
      console.log(`\n=== VISUAL FRAME (${width} cols) ===\n${frame}\n==============================`)

      const iCtx = frame.indexOf("上下文占用")
      const iComp = frame.indexOf("压缩 [T1]×3→[T2]")
      const iMig = frame.indexOf("迁移历史索引")
      const iGoal = frame.indexOf("目标: 完成侧栏重构")
      const iSum = frame.indexOf("摘要块")

      expect(iCtx).toBeGreaterThanOrEqual(0)
      expect(iComp).toBeGreaterThan(iCtx)
      expect(iMig).toBeGreaterThan(iComp)
      expect(iGoal).toBeGreaterThan(iMig)
      expect(iSum).toBeGreaterThan(iGoal)
      expect(SIDEBAR_PRIORITY.CACHE).toBeLessThan(SIDEBAR_PRIORITY.SUMMARY)
      expect(SIDEBAR_PRIORITY.SUMMARY).toBeLessThan(SIDEBAR_PRIORITY.CACHE_DROPS)
      expect(frame).toContain("█")
      expect(frame).toContain("18/40")
      renderer.destroy()
    }
  })

  test("关闭 showCompactionProgress 开关后压缩进度条完全隐藏；迁移弹窗正确弹出通知", async () => {
    let dialogOpts: { title?: string } | undefined
    const ctx = fakeContext(42, (opts) => {
      dialogOpts = opts as { title?: string }
    })
    const offSettings: Settings = { ...DEFAULT_SETTINGS, locale: "zh", showCompactionProgress: false }
    const active: CompactionProgressPayload = {
      sessionID: "ses_off",
      active: true,
      kind: "fold",
      fromTier: 0,
      toTier: 1,
      sourceCount: 5,
      stageIndex: 1,
      estimatedStages: 1,
      completedStages: 0,
      stageStartedAt: Date.now() - 2000,
      startedAt: Date.now() - 2000,
      updatedAt: Date.now(),
    }

    const { captureCharFrame, renderOnce, renderer } = await testRender(
      () => (
        <CompactionProgressPanel
          context={ctx}
          sessionID="ses_off"
          settings={offSettings}
          overrideProgress={() => active}
        />
      ),
      { width: 42, height: 6 },
    )
    await renderOnce()
    expect(captureCharFrame().trim()).toBe("")
    renderer.destroy()

    await showMigrationNoticeDialog(ctx, offSettings, 25)
    expect(dialogOpts?.title).toContain("正在后台迁移历史搜索索引")
  })

  test("红队加固：单插件 render 抛错被 ErrorBoundary 隔离、宿主移交容错、坏 globalThis 自愈、20 列极窄 CJK 截断", async () => {
    ;(globalThis as Record<PropertyKey, unknown>)[SIDEBAR_HUB_SYMBOL] = { items: {}, listeners: null }
    const ctx = fakeContext(42)
    registerSidebarItem(ctx, {
      id: "broken:plugin",
      priority: 10,
      render: () => {
        throw new Error("boom from broken plugin")
      },
    })
    registerSidebarItem(ctx, {
      id: "healthy:plugin",
      priority: 20,
      render: () => <text>健康插件正常显示</text>,
    })

    const hub = getSidebarHub()
    const { captureCharFrame, renderOnce, renderer } = await testRender(
      () => <SidebarHubHost hub={hub} sessionID="ses_iso" />,
      { width: 42, height: 8 },
    )
    await renderOnce()
    expect(captureCharFrame()).toContain("健康插件正常显示")
    renderer.destroy()

    resetSidebarHubForTest()
    let mountedOnC = false
    const ctxA = {
      ...fakeContext(42),
      ui: {
        ...fakeContext(42).ui,
        slot: () => () => {
          throw new Error("dispose failed on A")
        },
      },
    } as unknown as Context
    const ctxB = {
      ...fakeContext(42),
      ui: {
        ...fakeContext(42).ui,
        slot: () => {
          throw new Error("slot mount failed on B")
        },
      },
    } as unknown as Context
    const ctxC = {
      ...fakeContext(42),
      ui: {
        ...fakeContext(42).ui,
        slot: () => {
          mountedOnC = true
          return () => undefined
        },
      },
    } as unknown as Context

    const offA = registerSidebarItem(ctxA, { id: "a", priority: 10, render: () => <text>A</text> })
    registerSidebarItem(ctxB, { id: "b", priority: 20, render: () => <text>B</text> })
    registerSidebarItem(ctxC, { id: "c", priority: 30, render: () => <text>C</text> })
    expect(() => offA()).not.toThrow()
    expect(mountedOnC).toBe(true)

    expect(truncateDisplay("正在压缩 原文→[T1]", 10)).toContain("…")
    const narrow = await testRender(
      () => (
        <RainbowBarView
          title="正在压缩 原文→[T1]"
          badge="1/3"
          ratio={0.65}
          cells={6}
          mutedColor="#888888"
          titleColor="#ffffff"
          maxHeaderWidth={18}
        />
      ),
      { width: 20, height: 4 },
    )
    await narrow.renderOnce()
    const narrowFrame = narrow.captureCharFrame()
    expect(narrowFrame).toContain("1/3")
    expect(narrowFrame).toContain("65%")
    narrow.renderer.destroy()
  })

  test("GroupedProgressPanel 按任务分组渲染下载与索引进度，并受 showBackgroundProgress 开关控制", async () => {
    const ctx = fakeContext(42)
    const now = Date.now()
    const items: readonly ProgressGroupPayload[] = [
      {
        id: "semantic-model-download",
        group: "model",
        label: "blink-64M (hf-mirror.com)",
        badge: "18.4/72.1 MB",
        ratio: 0.25,
        active: true,
        startedAt: now - 1000,
        updatedAt: now,
      },
      {
        id: "semantic-vector-indexing",
        group: "indexing",
        label: "Vector index",
        badge: "32/100",
        ratio: 0.32,
        active: true,
        startedAt: now - 1000,
        updatedAt: now,
      },
    ]

    const onSettings: Settings = { ...DEFAULT_SETTINGS, locale: "zh", showBackgroundProgress: true }
    const shown = await testRender(
      () => (
        <GroupedProgressPanel
          context={ctx}
          sessionID="ses_grp"
          settings={onSettings}
          overrideItems={() => items}
        />
      ),
      { width: 42, height: 10 },
    )
    await shown.renderOnce()
    const frame = shown.captureCharFrame()
    expect(frame).toContain("向量模型")
    expect(frame).toContain("索引构建")
    expect(frame).toContain("18.4/72.1 MB")
    expect(frame).toContain("32/100")
    shown.renderer.destroy()

    const offSettings: Settings = { ...DEFAULT_SETTINGS, locale: "zh", showBackgroundProgress: false }
    const hidden = await testRender(
      () => (
        <GroupedProgressPanel
          context={ctx}
          sessionID="ses_grp"
          settings={offSettings}
          overrideItems={() => items}
        />
      ),
      { width: 42, height: 10 },
    )
    await hidden.renderOnce()
    expect(hidden.captureCharFrame().trim()).toBe("")
    hidden.renderer.destroy()
  })
})
