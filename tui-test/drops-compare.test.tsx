import { testRender } from "@opentui/solid"
import { ScrollBoxRenderable, type BaseRenderable } from "@opentui/core"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal } from "solid-js"

import { resolveMessages } from "../src/i18n/index.ts"
import type { CacheDrop, CacheDropNode } from "../src/shared/cache-drops.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import { DropCompare } from "../src/tui/panel/drops-compare.tsx"
import { DropsDialog, NodeTextDialog } from "../src/tui/panel/drops-dialog.tsx"

const copy = resolveMessages("zh")

/** 输入：无；输出：对比组件需要的最小主题。 */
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

/** 测试里手动调用 keyboard factory 取命令列表模拟按键。 */
type KeymapFactory = () => { readonly commands: readonly { readonly bind: string; readonly run: () => void }[] }
const keymapFactories: KeymapFactory[] = []

/** 输入：按键名；输出：无；预期：找到第一条绑定该键的命令并执行，找不到抛错让测试红。 */
function runKeyCommand(bind: string): void {
  for (const factory of keymapFactories) {
    for (const command of factory().commands ?? []) {
      if (command.bind === bind) {
        command.run()
        return
      }
    }
  }
  throw new Error(`key command missing: ${bind}`)
}

/** 输入：渲染节点；输出：该节点的 focused 状态（测试替身里可能读不到）。 */
function focusedOf(box: ScrollBoxRenderable | undefined): boolean | undefined {
  return (box as (ScrollBoxRenderable & { readonly focused?: boolean }) | undefined)?.focused
}

/** 输入：记录；输出：带 RPC 替身的 TUI 上下文。 */
function fakeContext(drops: readonly CacheDrop[]): Context {
  return {
    theme: fakeTheme(),
    renderer: { height: 40, width: 120 },
    location: { directory: "/work" },
    ui: {
      dialog: {
        show: () => {},
        set: () => {},
        clear: () => {},
      },
    },
    data: {
      on: () => () => {},
    },
    keymap: {
      layer: (factory: KeymapFactory) => {
        keymapFactories.push(factory)
        return () => {}
      },
    },
    client: {
      rpc: () => ({
        cacheHistoryGet: () => Promise.resolve({ samples: [], drops }),
      }),
    },
  } as unknown as Context
}

/** 输入：id + 可选内联报文；输出：一条带断点的缓存突变记录。 */
function drop(id: string, bodies?: CacheDrop["bodies"]): CacheDrop {
  return {
    messageID: id,
    at: Date.UTC(2026, 0, 1, 3, 4),
    prevMessageID: `prev-${id}`,
    prompt: 1_000,
    hit: 400,
    hitRate: 40,
    prevPrompt: 1_000,
    prevHit: 900,
    prevHitRate: 90,
    dropPp: 50,
    kind: "primary",
    cause: "system",
    breakPoint: { segment: "system[0]", offset: 3, before: "AAAA", after: "AABA" },
    request: { segment: "system[0]", text: '{"role":"system","content":"AABA"}', truncated: false },
    ...(bodies === undefined ? {} : { bodies }),
  }
}

/**
 * 输入：一帧文本 + 行内锚点 + 可选行匹配函数。
 * 输出：命中行的行号与锚点所在显示列。
 * 预期：不写死坐标，CJK 宽度差异下仍点中目标。
 */
function locate(
  frame: string,
  anchor: string,
  match: (line: string) => boolean = (line) => line.includes(anchor),
): { readonly row: number; readonly col: number } {
  const lines = frame.split("\n")
  const row = lines.findIndex(match)
  const line = lines[row]
  if (row < 0 || line === undefined) throw new Error(`frame missing ${anchor}`)
  const index = line.indexOf(anchor)
  const width = Array.from(index < 0 ? "" : line.slice(0, index)).reduce((sum, char) => {
    const code = char.codePointAt(0) ?? 0
    const wide = code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f
    return sum + (wide ? 2 : 1)
  }, 0)
  return { row, col: width + 1 }
}

/**
 * 输入：渲染树节点；输出：树里全部 scrollbox 渲染节点。
 * 预期：横向滚动断言用；scrollWidth 是布局内容宽，被视口拉伸时等于自身宽度。
 */
function collectScrollboxes(node: BaseRenderable, out: ScrollBoxRenderable[] = []): ScrollBoxRenderable[] {
  for (const child of node.getChildren()) {
    if (child instanceof ScrollBoxRenderable) out.push(child)
    collectScrollboxes(child, out)
  }
  return out
}

describe("DropCompare", () => {
  test("左右两栏各自带行号，变化行用 -/+ 标出", async () => {
    const record = drop("m2", {
      body: '{"model":"m","system":"B"}',
      previousBody: '{"model":"m","system":"A"}',
    })
    const app = await testRender(
      () => <DropCompare context={fakeContext([])} sessionID="ses_a" drop={record} copy={copy} onBack={() => {}} />,
      { width: 120, height: 40 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(copy.drops.compareTitle))
      expect(frame).toContain(copy.drops.prevColumn)
      expect(frame).toContain(copy.drops.curColumn)
      expect(frame).toMatch(/- *"system": *"A"/)
      expect(frame).toMatch(/\+ *"system": *"B"/)
      expect(frame).toContain("1")
    } finally {
      app.renderer.destroy()
    }
  })

  test("没有内联报文时退回记录里的断点摘录", async () => {
    const app = await testRender(
      () => <DropCompare context={fakeContext([])} sessionID="ses_a" drop={drop("m2")} copy={copy} onBack={() => {}} />,
      { width: 120, height: 40 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(copy.drops.compareTitle))
      expect(frame).toMatch(/- *AAAA/)
      expect(frame).toMatch(/\+ *AABA/)
    } finally {
      app.renderer.destroy()
    }
  })

  test("终端很矮时 esc 完整显示在同一行，不被折成两半", async () => {
    // 旧布局 esc 没设宽度与 wrapMode，标题过长时被 flex 挤到只剩 2 列，"esc" 折成 "es"+"c"。
    const lines = Array.from({ length: 4_100 }, (_, i) => `"k${i}": ${i}`)
    const body = `{${lines.join(",\n")}}`
    const height = 20
    const app = await testRender(
      () => (
        <DropCompare
          context={{ ...fakeContext([]), renderer: { height, width: 120 } }}
          sessionID="ses_a"
          drop={drop("m2", { body, previousBody: body })}
          copy={copy}
          onBack={() => {}}
        />
      ),
      { width: 120, height },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(copy.drops.prevColumn))
      // 旧布局标题行是 box+多 text，esc 被 flex 挤到标题的下一行独占；新布局 esc 与标题同行。
      const titleRow = frame.split("\n").find((line) => line.includes(copy.drops.compareTitle)) ?? ""
      expect(titleRow).toContain(copy.drops.closeLabel)
    } finally {
      app.renderer.destroy()
    }
  })

  test("点 esc 返回上一层", async () => {
    let backs = 0
    const app = await testRender(
      () => (
        <DropCompare
          context={fakeContext([])}
          sessionID="ses_a"
          drop={drop("m2")}
          copy={copy}
          onBack={() => {
            backs += 1
          }}
        />
      ),
      { width: 120, height: 40 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(copy.drops.compareTitle))
      const esc = locate(frame, copy.drops.closeLabel)
      await app.mockMouse.click(esc.col, esc.row)
      expect(backs).toBe(1)
    } finally {
      app.renderer.destroy()
    }
  })

  test("左右两栏在同一行同时出现", async () => {
    const app = await testRender(
      () => (
        <DropCompare
          context={fakeContext([])}
          sessionID="ses_a"
          drop={drop("m2", { body: "a", previousBody: "b" })}
          copy={copy}
          onBack={() => {}}
        />
      ),
      { width: 120, height: 40 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(copy.drops.prevColumn))
      const header = frame.split("\n").find((line) => line.includes(copy.drops.prevColumn)) ?? ""
      expect(header).toContain(copy.drops.curColumn)
      expect(frame).not.toContain("‹")
    } finally {
      app.renderer.destroy()
    }
  })

  test("完整报文很长也能读进来（不截断）", async () => {
    const long = `{"content":"${"x".repeat(5000)}"}`
    const app = await testRender(
      () => (
        <DropCompare
          context={fakeContext([])}
          sessionID="ses_a"
          drop={drop("m2", { body: long, previousBody: long })}
          copy={copy}
          onBack={() => {}}
        />
      ),
      { width: 120, height: 40 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(copy.drops.compareTitle))
      expect(frame).toContain("xxxx")
    } finally {
      app.renderer.destroy()
    }
  })

  test("最长行超出栏宽时横向能滚到行尾", async () => {
    const long = `{"content":"${"x".repeat(300)}"}`
    const app = await testRender(
      () => (
        <DropCompare
          context={fakeContext([])}
          sessionID="ses_a"
          drop={drop("m2", { body: long, previousBody: long })}
          copy={copy}
          onBack={() => {}}
        />
      ),
      { width: 120, height: 40 },
    )
    app.renderer.start()
    try {
      await app.waitForFrame((value) => value.includes(copy.drops.compareTitle))
      const boxes = collectScrollboxes(app.renderer.root)
      const columns = boxes.filter((box) => box.scrollX)
      expect(columns.length).toBeGreaterThanOrEqual(2)
      // scrollWidth 由 native 布局同步，测试环境读不到；断言布局前提：行盒必须显式比视口宽，
      // 否则 content 被拉伸成视口等宽，横向没有可滚范围。
      for (const column of columns) {
        const widest = Math.max(...column.content.getChildren().map((child) => child.width))
        expect(widest).toBeGreaterThan(column.viewport.width)
      }
    } finally {
      app.renderer.destroy()
    }
  })

  test("大报文只渲染可视窗口行（虚拟滚动），渲染行数远小于总行数", async () => {
    keymapFactories.length = 0
    const lines = Array.from({ length: 200 }, (_, i) => `"k${i.toString()}": ${i.toString()}`)
    const body = `{${lines.join(",\n")}}`
    const app = await testRender(
      () => (
        <DropCompare
          context={{ ...fakeContext([]), renderer: { height: 20, width: 120 } }}
          sessionID="ses_a"
          drop={drop("m2", { body, previousBody: body })}
          copy={copy}
          onBack={() => {}}
        />
      ),
      { width: 120, height: 20 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes('"k0"'))
      expect(frame).not.toContain('"k150"')
      const columns = collectScrollboxes(app.renderer.root).filter((box) => box.scrollX)
      expect(columns.length).toBeGreaterThanOrEqual(2)
      // 20 行终端的面板高 11，窗口 = 11 + 前后缓冲 8 = 19 行 + 底部占位盒，远小于 202 行全量。
      for (const column of columns) {
        expect(column.content.getChildren().length).toBeLessThan(40)
      }
    } finally {
      app.renderer.destroy()
    }
  })

  test("Tab 切换焦点栏、方向键与 End 移动虚拟窗口", async () => {
    keymapFactories.length = 0
    const lines = Array.from({ length: 200 }, (_, i) => `"k${i.toString()}": ${i.toString()}`)
    const body = `{${lines.join(",\n")}}`
    const app = await testRender(
      () => (
        <DropCompare
          context={{ ...fakeContext([]), renderer: { height: 20, width: 120 } }}
          sessionID="ses_a"
          drop={drop("m2", { body, previousBody: body })}
          copy={copy}
          onBack={() => {}}
        />
      ),
      { width: 120, height: 20 },
    )
    app.renderer.start()
    try {
      await app.waitForFrame((value) => value.includes('"k0"'))
      const columns = collectScrollboxes(app.renderer.root).filter((box) => box.scrollX)
      const left = columns[0]
      const right = columns[1]
      if (left === undefined || right === undefined) throw new Error("compare columns missing")
      await app.waitForFrame(() => focusedOf(left) === true)
      runKeyCommand("tab")
      await app.waitForFrame(() => focusedOf(right) === true)
      expect(focusedOf(left)).toBe(false)

      for (let step = 0; step < 30; step += 1) runKeyCommand("down")
      const moved = await app.waitForFrame((value) => value.includes('"k35"'))
      expect(moved).toContain('"k35"')
      expect(left.content.getChildren().length).toBeLessThan(40)

      runKeyCommand("end")
      const ended = await app.waitForFrame((value) => value.includes('"k199"'))
      expect(ended).toContain('"k199"')

      runKeyCommand("home")
      await app.waitForFrame((value) => value.includes('"k0"'))
    } finally {
      app.renderer.destroy()
    }
  })

  test("左右两栏各自独立滚动，不互相带动", async () => {
    keymapFactories.length = 0
    const lines = Array.from({ length: 200 }, (_, i) => `"k${i.toString()}": ${i.toString()}`)
    const body = `{${lines.join(",\n")}}`
    const app = await testRender(
      () => (
        <DropCompare
          context={fakeContext([])}
          sessionID="ses_a"
          drop={drop("m2", { body, previousBody: body })}
          copy={copy}
          onBack={() => {}}
        />
      ),
      { width: 120, height: 40 },
    )
    app.renderer.start()
    // 输入：无；输出：等待轮询与下一帧；预期：跨过 SCROLL_POLL_MS 的 80ms 让各自虚拟窗口刷新。
    const settle = async (): Promise<string> => {
      await new Promise((resolve) => setTimeout(resolve, 140))
      await app.renderOnce()
      return app.captureCharFrame()
    }
    // 输入：帧 + 关键字；输出：该关键字在帧中出现的次数；预期：用于判断左右栏是否各自显示。
    const countIn = (frame: string, needle: string): number => {
      let count = 0
      let from = 0
      while (true) {
        const at = frame.indexOf(needle, from)
        if (at < 0) return count
        count += 1
        from = at + needle.length
      }
    }
    try {
      await app.waitForFrame((value) => value.includes('"k0"'))
      const columns = collectScrollboxes(app.renderer.root).filter((box) => box.scrollX)
      const left = columns[0]
      const right = columns[1]
      if (left === undefined || right === undefined) throw new Error("compare columns missing")

      // 只滚右栏：左栏必须留在顶部，右栏显示自己的后半段。
      right.scrollTop = 60
      const rightMoved = await settle()
      expect(left.scrollTop).toBe(0)
      expect(right.scrollTop).toBe(60)
      expect(countIn(rightMoved, '"k0"')).toBe(1)
      expect(countIn(rightMoved, '"k59"')).toBe(1)

      // 再只滚左栏：右栏保持原位，左栏显示自己的后段。
      left.scrollTop = 120
      const leftMoved = await settle()
      expect(left.scrollTop).toBe(120)
      expect(right.scrollTop).toBe(60)
      expect(countIn(leftMoved, '"k119"')).toBe(1)
      expect(countIn(leftMoved, '"k59"')).toBe(1)

      // 右栏向上滚也只影响自己，不拉左栏。
      right.scrollTop = 30
      const rightUp = await settle()
      expect(left.scrollTop).toBe(120)
      expect(right.scrollTop).toBe(30)
      expect(countIn(rightUp, '"k29"')).toBe(1)
      expect(countIn(rightUp, '"k119"')).toBe(1)
    } finally {
      app.renderer.destroy()
    }
  })

  test("左右两边各自连续显示完整报文，不插空占位行", async () => {
    const extra = Array.from({ length: 40 }, (_, i) => `"left_${i.toString()}": ${i.toString()}`)
    const leftBody = `{${extra.join(",")},"common": 7}`
    const rightBody = '{"common": 7}'
    const app = await testRender(
      () => (
        <DropCompare
          context={fakeContext([])}
          sessionID="ses_a"
          drop={drop("m2", { body: rightBody, previousBody: leftBody })}
          copy={copy}
          onBack={() => {}}
        />
      ),
      { width: 120, height: 40 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(copy.drops.compareTitle))
      // 左栏顶部显示上一条自己的连续开头；右栏顶部显示当前自己的第 2 行，不被左侧删除行挤到下方。
      expect(frame).toContain('"left_0": 0')
      expect(frame.match(/"common": 7/g)?.length ?? 0).toBe(1)
    } finally {
      app.renderer.destroy()
    }
  })

  test("节点内容超长行横向能滚到行尾（宽度不封顶 2000）", async () => {
    const node: CacheDropNode = {
      key: "content",
      chars: 3002,
      text: `"${"y".repeat(3000)}"`,
      truncated: false,
    }
    const app = await testRender(
      () => (
        <NodeTextDialog
          context={fakeContext([])}
          copy={copy}
          node={node}
          path={["content"]}
          body={undefined}
          onBack={() => {}}
        />
      ),
      { width: 120, height: 40 },
    )
    app.renderer.start()
    try {
      await app.waitForFrame((value) => value.includes(copy.drops.nodeTitle))
      const boxes = collectScrollboxes(app.renderer.root)
      const column = boxes.at(-1)
      if (column === undefined) throw new Error("scrollbox missing")
      expect(column.scrollX).toBe(true)
      const widest = Math.max(...column.content.getChildren().map((child) => child.width))
      expect(widest).toBeGreaterThan(2000)
    } finally {
      app.renderer.destroy()
    }
  })
})

describe("DropsDialog 的完整对比入口", () => {
  test("点「打开完整对比」切到对比界面", async () => {
    const drops = [drop("m2", { body: "a", previousBody: "b" })]
    const settings: Settings = { ...DEFAULT_SETTINGS, locale: "zh" }
    const context = fakeContext(drops)
    const app = await testRender(
      () => <DropsDialog context={context} sessionID="ses_a" settings={settings} />,
      { width: 120, height: 40 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(copy.drops.openCompare))
      const entry = locate(frame, copy.drops.openCompare)
      await app.mockMouse.click(entry.col, entry.row)
      const compare = await app.waitForFrame((value) => value.includes(copy.drops.compareTitle))
      expect(compare).toContain(copy.drops.prevColumn)
    } finally {
      app.renderer.destroy()
    }
  })

  test("断点摘录显示在「打开完整对比」上面", async () => {
    const drops = [drop("m2")]
    const settings: Settings = { ...DEFAULT_SETTINGS, locale: "zh" }
    const app = await testRender(
      () => <DropsDialog context={fakeContext(drops)} sessionID="ses_a" settings={settings} />,
      { width: 120, height: 40 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(copy.drops.openCompare))
      const breakRow = frame.split("\n").findIndex((line) => line.includes(copy.drops.break))
      const openRow = frame.split("\n").findIndex((line) => line.includes(copy.drops.openCompare))
      expect(breakRow).toBeGreaterThanOrEqual(0)
      expect(openRow).toBeGreaterThan(breakRow)
    } finally {
      app.renderer.destroy()
    }
  })
})
