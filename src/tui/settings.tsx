import type { Context } from "@opencode/plugin/tui/context"
import { createMemo, createSignal, onMount } from "solid-js"

import { resolveMessages } from "../i18n/index.ts"
import { contextRpc, rpcLocation } from "../shared/rpc.ts"
import { localeArgument, type Settings } from "../shared/settings.ts"
import type { UpdateCheckResult } from "../shared/update.ts"
import { currentKeyOf } from "./settings/models.ts"
import {
  buildModelSectionOptions,
  buildSectionOptions,
  buildSettingsOptions,
  itemsOfGroup,
  type SettingsAction,
  type SettingsGroup,
  type SettingsSection,
} from "./settings/options.ts"
import { createGlobalFields } from "./settings/fields.tsx"
import { createModelEditor, type Flow } from "./settings/model-editor.tsx"
import { createCalibration } from "./settings/calibration.tsx"
import { createUpdateMenu, DEFAULT_UPDATE_DEPS, type UpdateDeps } from "./update-menu.tsx"
import { updateEntryState } from "./update-entry.ts"
import type { UpdateSettings } from "./types.ts"

/**
 * 输入：TUI 插件上下文 + 设置；`updateDeps` 仅供测试注入。
 * 输出：注册 /compressed-context 命令（斜杠 + 命令面板）。
 * 预期：打开设置菜单；所有文案来自语言文件，切换语言后命令会重新注册。
 *       字段开窗、按模型编辑、校准分别委托同目录子模块的工厂，入口只组装导航。
 */
export function SettingsCommand(props: {
  readonly context: Context
  readonly settings: Settings
  readonly updateSettings: UpdateSettings
  readonly updateDeps?: UpdateDeps
}) {
  const copy = createMemo(() => resolveMessages(localeArgument(props.settings.locale)))
  const [resolvedWindow, setResolvedWindow] = createSignal<number | undefined>(undefined)
  const [updateResult, setUpdateResult] = createSignal<UpdateCheckResult | undefined>(undefined)
  /** 输入：无；输出：打开更新菜单的函数。预期：测试可注入假 registry 与假 spawn。 */
  const openUpdate = createUpdateMenu(props.context, copy, {
    deps: props.updateDeps ?? DEFAULT_UPDATE_DEPS,
    onResult: setUpdateResult,
  })

  /** 输入：无；输出：当前生效的窗口；预期：只剩模型原生窗口——全局不再有上限设置。 */
  const currentWindow = (): number | undefined => resolvedWindow()

  /** 输入：sessionID；输出：无；预期：按会话模型拉取原生窗口，失败保留旧值。 */
  const fetchWindow = async (sessionID: string | undefined): Promise<void> => {
    try {
      const got = await contextRpc(props.context.client).settingsGet(
        sessionID === undefined ? {} : { sessionID },
        rpcLocation(props.context),
      )
      if (typeof got.resolvedWindow === "number" && got.resolvedWindow > 0) setResolvedWindow(got.resolvedWindow)
    } catch {
      // server plugin not loaded
    }
  }

  /** 输入：无；输出：当前路由的 sessionID；预期：不在会话页时返回 undefined。 */
  const routeSessionID = (): string | undefined => {
    const route = props.context.ui.router.current()
    return route.type === "session" ? route.sessionID : undefined
  }

  // 读取当前会话模型的原生窗口，auto 时也能把绝对值换算成百分比。
  onMount(() => {
    void fetchWindow(routeSessionID())
  })

  const fields = createGlobalFields({
    context: props.context,
    settings: props.settings,
    updateSettings: props.updateSettings,
    copy,
    currentWindow,
  })
  const modelEditor = createModelEditor({
    context: props.context,
    settings: props.settings,
    updateSettings: props.updateSettings,
    copy,
  })
  const calibration = createCalibration({
    context: props.context,
    copy,
    currentModel: modelEditor.currentModel,
    keyLabel: modelEditor.keyLabel,
  })

  /**
   * 每个菜单项自己的处理（穷举表：新增动作漏写处理器时编译期报错，不再静默无-op）。
   * 返回 true 表示已经在屏幕上打开了弹窗：调用方不要再重开列表，否则会把弹窗顶掉。
   */
  const handlers: Record<SettingsAction, () => boolean | Promise<boolean>> = {
    show: async () => {
      await props.updateSettings((draft) => {
        draft.enabled = !draft.enabled
      })
      return false
    },
    threshold: () => {
      fields.openThreshold()
      return true
    },
    nudge: () => {
      fields.openNudge()
      return true
    },
    blockPercent: () => {
      fields.openSummaryBlock()
      return true
    },
    totalPercent: () => {
      fields.openSummaryTotal()
      return true
    },
    summaryLanguage: async () => {
      await fields.openSummaryLanguage()
      return false
    },
    summaryFormat: async () => {
      await fields.openSummaryFormat()
      return false
    },
    autoCompress: async () => {
      await fields.toggleSetting("autoCompress")
      return false
    },
    enableCompressTool: async () => {
      await fields.toggleSetting("enableCompressTool")
      return false
    },
    enableDecompressTool: async () => {
      await fields.toggleSetting("enableDecompressTool")
      return false
    },
    enableCheckpointTreeTool: async () => {
      await fields.toggleSetting("enableCheckpointTreeTool")
      return false
    },
    cacheDropsEnabled: async () => {
      await fields.toggleSetting("cacheDropsEnabled")
      return false
    },
    cacheDropsIgnoreAppend: async () => {
      await fields.toggleSetting("cacheDropsIgnoreAppend")
      return false
    },
    billingGuardEnabled: async () => {
      await fields.toggleSetting("billingGuardEnabled")
      return false
    },
    billingGuardPlacement: async () => {
      await fields.openBillingPlacement()
      return false
    },
    showCacheDrops: async () => {
      await fields.toggleSetting("showCacheDrops")
      return false
    },
    cacheDropsThreshold: () => {
      fields.openCacheDropsThreshold()
      return true
    },
    cacheDropsMaxRecords: () => {
      fields.openCacheDropsMaxRecords()
      return true
    },
    recentT1Blocks: () => {
      fields.openRecentT1()
      return true
    },
    showTimeline: async () => {
      await fields.toggleSetting("showTimeline")
      return false
    },
    showBlockTokens: async () => {
      await fields.toggleSetting("showBlockTokens")
      return false
    },
    showCacheChart: async () => {
      await fields.toggleSetting("showCacheChart")
      return false
    },
    showCacheLog: async () => {
      await fields.toggleSetting("showCacheLog")
      return false
    },
    showSummaries: async () => {
      await fields.toggleSetting("showSummaries")
      return false
    },
    decompressShowTokens: async () => {
      await fields.toggleSetting("decompressShowTokens")
      return false
    },
    decompressInlineMax: () => {
      fields.openDecompressInline()
      return true
    },
    decompressTempCap: () => {
      fields.openDecompressCap()
      return true
    },
    decompressTempMaxAgeHours: () => {
      fields.openDecompressMaxAge()
      return true
    },
    language: async () => {
      await fields.openLocale()
      return false
    },
  }

  /** 输入：分组；输出：back 回上一层，done 结束（弹窗已在上面）。预期：Esc 逐层返回，动作完留在本组。 */
  async function openGroup(group: SettingsGroup): Promise<Flow> {
    for (;;) {
      const picked = await props.context.ui.dialog.select<SettingsAction>({
        title: copy().settings.categories[group],
        options: itemsOfGroup(
          buildSettingsOptions({ settings: props.settings, copy: copy(), window: currentWindow() }),
          group,
        ),
      })
      if (picked === undefined) return "back"
      if (await handlers[picked]()) return "done"
    }
  }

  /** 输入：无；输出：back 回第一层，done 结束。预期：按模型的三项循环。 */
  async function openModelSection(): Promise<Flow> {
    for (;;) {
      const model = modelEditor.currentModel()
      const currentKey = currentKeyOf(modelEditor.modelEntries(), model)
      const calibrationState =
        model === undefined ? undefined : await calibration.fetchCalibration(`${model.providerID}/${model.id}`)
      const picked = await props.context.ui.dialog.select<"current" | "overrides" | "calibration">({
        title: copy().settings.sectionModel,
        options: buildModelSectionOptions({
          settings: props.settings,
          copy: copy(),
          ...(currentKey === undefined ? {} : { currentModel: modelEditor.keyLabel(currentKey) }),
          ...(model === undefined ? {} : { calibration: calibration.calibrationFooter(calibrationState) }),
        }),
      })
      if (picked === undefined) return "back"
      const result =
        picked === "current"
          ? await modelEditor.openCurrentModel()
          : picked === "overrides"
            ? await modelEditor.openOverrides()
            : await calibration.openCalibration()
      if (result === "done") return "done"
    }
  }

  /**
   * 输入：无。
   * 输出：无。
   * 预期：第一层是 默认设置 / 按模型 / 摘要 / 开关 / 解压 / 界面 / 检查更新；
   *       esc 逐层返回，最外层才关闭；更新菜单关闭后回到第一层。
   */
  async function openSettings(): Promise<void> {
    for (;;) {
      // 每次打开菜单都按当前会话模型刷新窗口，避免显示成别的模型。
      await fetchWindow(routeSessionID())
      const currentKey = currentKeyOf(modelEditor.modelEntries(), modelEditor.currentModel())
      const section = await props.context.ui.dialog.select<SettingsSection>({
        title: copy().settings.title,
        options: buildSectionOptions({
          settings: props.settings,
          copy: copy(),
          updateEntry: updateEntryState(copy(), updateResult(), {
            warning: props.context.theme.text.feedback.warning.base,
            error: props.context.theme.text.feedback.error.base,
          }),
          ...(currentKey === undefined ? {} : { currentModel: modelEditor.keyLabel(currentKey) }),
        }),
      })
      if (section === undefined) return
      if (section === "update") {
        // 更新结束后退出设置，让结果 toast 显示在正常会话上。
        if (await openUpdate()) return
        continue
      }
      const result = section === "models" ? await openModelSection() : await openGroup(section)
      if (result === "done") return
    }
  }

  props.context.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "compressed-context.settings",
        title: copy().command.title,
        description: copy().command.description,
        group: copy().command.group,
        slash: { name: "compressed-context" },
        palette: true,
        run() {
          void openSettings()
        },
      },
    ],
  }))

  return null
}
