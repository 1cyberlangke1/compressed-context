/**
 * 输入：无。
 * 输出：TUI 测试共享的最小暗色主题替身。
 * 预期：统一各 TUI 测试文件中的 `fakeTheme()`，消除重复样板。
 */

import type { Context } from "@opencode/plugin/tui/context"

export function fakeTheme(): Context["theme"] {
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
