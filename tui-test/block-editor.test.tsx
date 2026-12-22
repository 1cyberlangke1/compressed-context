import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"

import { resolveMessages } from "../src/i18n/index.ts"
import type { SummaryBlock } from "../src/shared/blocks.ts"
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts"
import { BlockEditorDialog } from "../src/tui/panel/block-editor.tsx"
import { SummaryDialog, SummarySection } from "../src/tui/panel/summaries.tsx"
import { fakeTheme } from "./helpers.ts"

/** 输入：无；输出：弹窗需要的最小上下文。 */
function fakeContext(height = 40, rpc: Record<string, unknown> = {}): Context {
  return {
    theme: fakeTheme(),
    renderer: { height },
    location: { directory: "/work" },
    keymap: { layer: () => {} },
    ui: {
      dialog: { show: () => {}, set: () => {}, clear: () => {} },
      toast: { show: () => {} },
    },
    client: { rpc: () => rpc },
  } as unknown as Context
}

/** 输入：无；输出：一个带固定正文的 Babel 块。 */
function fakeBlock(): SummaryBlock {
  return {
    id: "b1",
    tier: 1,
    height: 1,
    format: "babel",
    title: "标题",
    at: 1,
    sourceTokens: 100,
    summaryTokens: 10,
    body: "T=标题|G=目标\nPREFILL_MARKER",
  }
}

const copy = resolveMessages("zh").blockEditor

describe("摘要块弹窗", () => {
  test("阅读弹窗右上角先 ✎ 后 esc", async () => {
    const app = await testRender(
      () => (
        <SummaryDialog
          context={fakeContext()}
          theme={fakeTheme()}
          block={fakeBlock()}
          copy={copy}
          sessionID="ses_a"
          onSaved={() => {}}
        />
      ),
      { width: 60, height: 20 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes("esc"))
      const header = frame.split("\n").find((line) => line.includes("esc")) ?? ""
      expect(header).toContain("✎")
      // esc 恒在最右：✎ 必须出现在 esc 左边。
      expect(header.indexOf("✎")).toBeLessThan(header.indexOf("esc"))
    } finally {
      app.renderer.destroy()
    }
  })

  test("编辑器直接预填原正文，不是空白输入框", async () => {    const app = await testRender(
      () => (
        <BlockEditorDialog
          context={fakeContext(24)}
          copy={copy}
          sessionID="ses_a"
          block={fakeBlock()}
          onSaved={() => {}}
        />
      ),
      { width: 60, height: 24 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes("PREFILL_MARKER"))
      expect(frame).toContain(copy.title)
      expect(frame).toContain("PREFILL_MARKER")
      expect(frame).toContain(copy.hint)
    } finally {
      app.renderer.destroy()
    }
  })

  test("鼠标悬停 ✎ 变青、esc 变红", async () => {
    const app = await testRender(
      () => (
        <SummaryDialog
          context={fakeContext()}
          theme={fakeTheme()}
          block={fakeBlock()}
          copy={copy}
          sessionID="ses_a"
          onSaved={() => {}}
        />
      ),
      { width: 60, height: 20 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes("esc"))
      const line = frame.split("\n").find((value) => value.includes("esc")) ?? ""
      const row = frame.split("\n").findIndex((value) => value.includes("esc"))
      /** 输入：行内字符下标；输出：终端显示列（CJK 占两列）。 */
      const column = (index: number): number => {
        let width = 0
        for (const char of Array.from(line).slice(0, index)) {
          width += (char.codePointAt(0) ?? 0) > 0x1100 ? 2 : 1
        }
        return width
      }
      /** 输入：子串；输出：该子串第一个 span 的前景色。 */
      const foreground = (needle: string): readonly number[] => {
        const captured = app.captureSpans()
        for (const capturedLine of captured.lines) {
          for (const span of capturedLine.spans) {
            if (span.text.includes(needle)) {
              // 截帧里的颜色是 0-1 归一化的，转回 0-255 好写断言。
              return [span.fg.r, span.fg.g, span.fg.b].map((value) => Math.round(value * 255))
            }
          }
        }
        return []
      }

      // 悬停前：两个都是 muted (#888888)。
      expect(foreground("esc")).toEqual([136, 136, 136])

      await app.mockMouse.moveTo(column(line.indexOf("esc")), row)
      await app.waitFor(() => foreground("esc").join(",") === "255,0,0")
      expect(foreground("esc")).toEqual([255, 0, 0])

      await app.mockMouse.moveTo(column(line.indexOf("✎")), row)
      await app.waitFor(() => foreground("✎").join(",") === "0,170,255")
      expect(foreground("✎")).toEqual([0, 170, 255])
    } finally {
      app.renderer.destroy()
    }
  })

  test("编辑器里取消悬停变红、保存悬停变绿", async () => {
    const app = await testRender(
      () => (
        <BlockEditorDialog
          context={fakeContext(24)}
          copy={copy}
          sessionID="ses_a"
          block={fakeBlock()}
          onSaved={() => {}}
        />
      ),
      { width: 60, height: 24 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(copy.cancel))
      const line = frame.split("\n").find((value) => value.includes(copy.cancel)) ?? ""
      const row = frame.split("\n").findIndex((value) => value.includes(copy.cancel))
      /** 输入：行内字符下标；输出：终端显示列（CJK 占两列）。 */
      const column = (index: number): number => {
        let width = 0
        for (const char of Array.from(line).slice(0, index)) {
          width += (char.codePointAt(0) ?? 0) > 0x1100 ? 2 : 1
        }
        return width
      }
      /** 输入：子串；输出：0-255 的前景色。 */
      const foreground = (needle: string): readonly number[] => {
        const captured = app.captureSpans()
        for (const capturedLine of captured.lines) {
          for (const span of capturedLine.spans) {
            if (span.text.includes(needle)) {
              return [span.fg.r, span.fg.g, span.fg.b].map((value) => Math.round(value * 255))
            }
          }
        }
        return []
      }

      await app.mockMouse.moveTo(column(line.indexOf(copy.cancel)), row)
      await app.waitFor(() => foreground(copy.cancel).join(",") === "255,0,0")
      expect(foreground(copy.cancel)).toEqual([255, 0, 0])

      await app.mockMouse.moveTo(column(line.indexOf(copy.save)), row)
      await app.waitFor(() => foreground(copy.save).join(",") === "0,255,0")
      expect(foreground(copy.save)).toEqual([0, 255, 0])
    } finally {
      app.renderer.destroy()
    }
  })

  test("编辑器默认显示尾追保缓存模式，点击可切换原地覆写", async () => {
    const app = await testRender(
      () => (
        <BlockEditorDialog
          context={fakeContext(24)}
          copy={copy}
          sessionID="ses_a"
          block={fakeBlock()}
          onSaved={() => {}}
        />
      ),
      { width: 70, height: 24 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(copy.modeTail))
      expect(frame).toContain(`[${copy.modeTail}]`)
      const line = frame.split("\n").find((value) => value.includes(copy.modeTail)) ?? ""
      const row = frame.split("\n").findIndex((value) => value.includes(copy.modeTail))
      let col = 0
      for (const char of Array.from(line).slice(0, line.indexOf(copy.modeTail))) {
        col += (char.codePointAt(0) ?? 0) > 0x1100 ? 2 : 1
      }
      await app.mockMouse.click(col + 1, row)
      const toggled = await app.waitForFrame((value) => value.includes(copy.modeInplace))
      expect(toggled).toContain(`[${copy.modeInplace}]`)
    } finally {
      app.renderer.destroy()
    }
  })

  test("摘要列表为带待合入纠错的块展示待合入标记", async () => {
    const app = await testRender(
      () => (
        <SummarySection
          context={fakeContext(24)}
          theme={fakeTheme()}
          copy={resolveMessages("zh")}
          settings={{ ...DEFAULT_SETTINGS, locale: "zh", showSummaries: true, summariesExpanded: true }}
          updateSettings={() => Promise.resolve()}
          blocks={[{ ...fakeBlock(), pendingCorrection: true }]}
          sessionID="ses_a"
          onSaved={() => {}}
        />
      ),
      { width: 60, height: 24 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(copy.pendingBadge))
      expect(frame).toContain(copy.pendingBadge)
    } finally {
      app.renderer.destroy()
    }
  })

  test("保存出错时仍保留模式切换按钮，用户可直接切换模式重试", async () => {
    const context = fakeContext(24, {
      blockUpdate: () => Promise.resolve({ ok: false, code: "chainBudget", a: "5000", b: "4000" }),
    })
    const app = await testRender(
      () => (
        <BlockEditorDialog
          context={context}
          copy={copy}
          sessionID="ses_a"
          block={fakeBlock()}
          onSaved={() => {}}
        />
      ),
      { width: 70, height: 24 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(copy.modeTail))
      // 先改动文本，避免 save() 因内容未变化直接关闭弹窗
      await app.mockInput.typeText("!")
      const saveLine = frame.split("\n").find((value) => value.includes(copy.save)) ?? ""
      const saveRow = frame.split("\n").findIndex((value) => value.includes(copy.save))
      let saveCol = 0
      for (const char of Array.from(saveLine).slice(0, saveLine.indexOf(copy.save))) {
        saveCol += (char.codePointAt(0) ?? 0) > 0x1100 ? 2 : 1
      }
      await app.mockMouse.click(saveCol + 1, saveRow)
      const errFrame = await app.waitForFrame((value) => value.includes("5000"))
      // 报错状态下模式切换按钮仍保持可见，不能消失
      expect(errFrame).toContain(`[${copy.modeTail}]`)
    } finally {
      app.renderer.destroy()
    }
  })

  test("待合入纠错块切换为原地覆写且文本未改动时仍触发保存 RPC", async () => {
    let called: Record<string, unknown> | undefined
    const context = fakeContext(24, {
      blockUpdate: (input: Record<string, unknown>) => {
        called = input
        return Promise.resolve({ ok: true })
      },
    })
    const app = await testRender(
      () => (
        <BlockEditorDialog
          context={context}
          copy={copy}
          sessionID="ses_a"
          block={{ ...fakeBlock(), pendingCorrection: true }}
          onSaved={() => {}}
        />
      ),
      { width: 70, height: 24 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(copy.modeTail))
      const modeLine = frame.split("\n").find((value) => value.includes(copy.modeTail)) ?? ""
      const modeRow = frame.split("\n").findIndex((value) => value.includes(copy.modeTail))
      let modeCol = 0
      for (const char of Array.from(modeLine).slice(0, modeLine.indexOf(copy.modeTail))) {
        modeCol += (char.codePointAt(0) ?? 0) > 0x1100 ? 2 : 1
      }
      await app.mockMouse.click(modeCol + 1, modeRow)
      const toggled = await app.waitForFrame((value) => value.includes(copy.modeInplace))
      const saveLine = toggled.split("\n").find((value) => value.includes(copy.save)) ?? ""
      const saveRow = toggled.split("\n").findIndex((value) => value.includes(copy.save))
      let saveCol = 0
      for (const char of Array.from(saveLine).slice(0, saveLine.indexOf(copy.save))) {
        saveCol += (char.codePointAt(0) ?? 0) > 0x1100 ? 2 : 1
      }
      await app.mockMouse.click(saveCol + 1, saveRow)
      await app.waitFor(() => called !== undefined)
      expect(called?.mode).toBe("inplace")
      expect(called?.text).toBe(fakeBlock().body)
    } finally {
      app.renderer.destroy()
    }
  })
})


