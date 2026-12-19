/**
 * 历史索引后台迁移非阻塞提示弹窗。
 *
 * 输入：TUI 上下文 + 当前设置 + 迁移总条数。
 * 输出：弹出清晰简短的提示窗口，告知用户旧对话历史正在后台迁入独立搜索库，
 *       侧边栏实时显示进度，关闭弹窗不影响后台迁移继续进行。
 */

import type { Context } from "@opencode/plugin/tui/context"

import { resolveMessages } from "../i18n/index.ts"
import { localeArgument, type Settings } from "../shared/settings.ts"

/** 弹出历史索引迁移通知窗口（Esc/Enter 立即关闭，不影响后台迁移）。 */
export async function showMigrationNoticeDialog(
  context: Context,
  settings: Settings,
  totalBlocks: number,
  isDisposed?: () => boolean,
): Promise<void> {
  if (isDisposed?.()) return
  const copy = resolveMessages(localeArgument(settings.locale))
  try {
    await context.ui.dialog.select({
      title: copy.progress.migrationDialogTitle,
      options: [
        {
          title: copy.progress.migrationDialogOk,
          description: copy.progress.migrationDialogBody(totalBlocks),
          value: "ok",
        },
      ],
    })
    return
  } catch (error) {
    if (isDisposed?.()) return
    const msg = error instanceof Error ? error.message : String(error)
    if (/abort|cancel|dismiss|close|unmount/i.test(msg)) return
    // 弹窗不可用时回退到非阻塞 toast
  }
  if (isDisposed?.()) return
  context.ui.toast.show({
    message: copy.progress.migrationDialogBody(totalBlocks),
    variant: "info",
  })
}
