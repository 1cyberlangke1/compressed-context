import { Plugin } from "@opencode/plugin/tui"

import { contextRpc, rpcLocation } from "../shared/rpc.ts"
import { configFileLayers } from "./config-layers.ts"
import { maybePromptNativeCompaction } from "./native-compaction-dialog.ts"
import { DropsDialog } from "./panel/drops-dialog.tsx"
import { createSettingsController } from "./settings-controller.ts"
import { registerTuiSlots } from "./slots.tsx"

export default Plugin.define({
  id: "compressed-context.tui",

  /**
   * 输入：TUI 插件上下文。
   * 输出：侧栏面板 + /compressed-context 设置命令。
   * 预期：设置从插件 JSONC 读取；写入失败回滚并提示。
   */
  async setup(context) {
    const layers = await configFileLayers(context)
    const rpc = contextRpc(context.client)
    // 每次调用现算路由：setup 时 context.location 可能还没就绪，不能把它固化成常量。
    const callOptions = (): ReturnType<typeof rpcLocation> => rpcLocation(context)
    // 设置读取带重试与就绪门控：热重载期间 settingsGet 失败也不能把默认值写回磁盘。
    const controller = await createSettingsController({ context, rpc, layers, callOptions })
    const { settings, updateSettings } = controller

    // 缓存突变走阅读弹窗：点侧栏行预选该条，/cache-drops 打开最新一条。
    const openDrops = (sessionID: string, messageID?: string): void => {
      context.ui.dialog.show(() => (
        <DropsDialog
          context={context}
          sessionID={sessionID}
          settings={settings}
          {...(messageID === undefined ? {} : { initial: messageID })}
        />
      ))
      context.ui.dialog.set({ size: "xlarge", centered: true })
    }

    // 侧栏分区与命令入口统一走槽位注册表（`slots.tsx`）：各分区是独立 slot，
    // 宿主 sidebar.content 的 gap 负责分区之间的空行；新增槽位只改注册表一处。
    const disposeSlots = registerTuiSlots(context, { settings, updateSettings, openDrops })

    // 等 UI 挂载后再弹；读取未就绪时不拿默认值触发原生压缩询问，检测或弹窗失败也不阻塞插件启动。
    const promptTimer = setTimeout(() => {
      if (!controller.ready()) return
      void maybePromptNativeCompaction(context, settings, updateSettings).catch(() => undefined)
    }, 0)

    return () => {
      clearTimeout(promptTimer)
      controller.dispose()
      for (const dispose of disposeSlots) dispose()
    }
  },
})

