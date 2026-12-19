import { describe, expect, it } from "vitest"

import { en } from "../src/i18n/en.ts"
import { resolveMessages } from "../src/i18n/index.ts"
import { zh } from "../src/i18n/zh.ts"

/** 输入：任意嵌套对象；输出：点分隔的叶子键路径。 */
function leafKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix]
  return Object.entries(value).flatMap(([key, child]) => leafKeys(child, prefix === "" ? key : `${prefix}.${key}`))
}

/** 输入：任意嵌套对象；输出：所有字符串叶子值。 */
function stringValues(value: unknown): string[] {
  if (typeof value === "string") return [value]
  if (typeof value !== "object" || value === null) return []
  return Object.values(value).flatMap((child) => stringValues(child))
}

describe("resolveMessages", () => {
  it("zh* 用中文，其余用英文", () => {
    expect(resolveMessages("zh-CN").title).toBe("上下文构成")
    expect(resolveMessages("en-US").title).toBe("Context breakdown")
    expect(resolveMessages("fr").title).toBe("Context breakdown")
  })
})

describe("语言文件", () => {
  it("中英文键一致且没有空文案", () => {
    expect(leafKeys(zh).sort()).toEqual(leafKeys(en).sort())
    for (const messages of [zh, en]) {
      expect(stringValues(messages).every((value) => value.trim().length > 0)).toBe(true)
    }
  })

  it("设置项标题不含前导 emoji，侧栏与突变图例包含对应图标", () => {
    for (const messages of [zh, en]) {
      const icons = messages.modelPanel.icons
      expect(messages.settings.threshold.startsWith(icons.threshold)).toBe(false)
      expect(messages.settings.nudgeGrowth.startsWith(icons.nudge)).toBe(false)
      expect(messages.settings.summaryBlockPercent.startsWith(icons.block)).toBe(false)
      expect(messages.settings.summaryTotalPercent.startsWith(icons.total)).toBe(false)
      expect(messages.settings.limit.startsWith(icons.window)).toBe(false)
      expect(messages.settings.recentT1Blocks.startsWith(icons.recent)).toBe(false)
      expect(messages.settings.sidebarLegend).toContain(icons.window)
      expect(messages.settings.sidebarLegend).toContain(icons.threshold)
      expect(messages.settings.dropsLegend).toContain(messages.drops.causeIcon.system)
      expect(messages.settings.dropsLegend).toContain(messages.drops.causeIcon.tools)
    }
  })
})
