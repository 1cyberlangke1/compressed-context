import type { Context } from "@opencode/plugin/tui/context"

import { formatTokens } from "../../shared/format.ts"
import type { Messages } from "../../i18n/index.ts"
import {
  effectiveDecompressInlineMax,
  effectiveDecompressTempCap,
  effectiveDecompressTempMaxAgeHours,
  effectiveSummaryBlockPercent,
  effectiveSummaryLanguage,
  effectiveSummaryTotalPercent,
  MAX_CACHE_DROPS_MAX_RECORDS,
  MAX_CACHE_DROPS_THRESHOLD,
  MAX_DECOMPRESS_INLINE_MAX,
  MAX_DECOMPRESS_TEMP_CAP,
  MAX_DECOMPRESS_TEMP_MAX_AGE_HOURS,
  MAX_NUDGE_GROWTH_TOKENS,
  maxSummaryPercent,
  MIN_CACHE_DROPS_MAX_RECORDS,
  MIN_CACHE_DROPS_THRESHOLD,
  MIN_DECOMPRESS_INLINE_MAX,
  MIN_DECOMPRESS_TEMP_CAP,
  MIN_DECOMPRESS_TEMP_MAX_AGE_HOURS,
  type BillingGuardPlacement,
  type LocaleSetting,
  type Settings,
  type SummaryFormat,
  type SummaryLanguage,
} from "../../shared/settings.ts"
import { CountDialog, PercentDialog, ThresholdDialog, TokenDialog } from "./dialogs.tsx"
import type { ToggleSetting } from "./options.ts"
import type { UpdateSettings } from "../types.ts"

/**
 * 输入：TUI 上下文 + 设置 + 写回函数 + 文案访问器 + 当前窗口。
 * 输出：全局设置各字段的开窗函数与布尔开关翻转函数。
 * 预期：与原 SettingsCommand 内闭包行为一致，弹窗确认后经 updateSettings 写回。
 */
export function createGlobalFields(props: {
  readonly context: Context
  readonly settings: Settings
  readonly updateSettings: UpdateSettings
  readonly copy: () => Messages
  readonly currentWindow: () => number | undefined
}) {
  const { copy, currentWindow } = props
  /**
   * 输入：TokenDialog 的差异字段 + 写回函数。
   * 输出：无。
   * 预期：统一弹窗与写回；allowZero 只在需要时传，避免把「允许 0」带给别的字段。
   */
  const openTokenField = (input: {
    readonly title: string
    readonly hint: string
    readonly invalid: string
    readonly placeholder: string
    readonly initial: string
    readonly min: number
    readonly max: number
    readonly allowZero?: boolean
    readonly apply: (draft: Settings, value: number) => void
  }): void => {
    props.context.ui.dialog.show(() => (
      <TokenDialog
        context={props.context}
        copy={copy()}
        title={input.title}
        hint={input.hint}
        invalid={input.invalid}
        placeholder={input.placeholder}
        initial={input.initial}
        min={input.min}
        max={input.max}
        {...(input.allowZero === true ? { allowZero: true } : {})}
        onConfirm={(value) => {
          void props.updateSettings((draft) => {
            input.apply(draft, value)
          })
        }}
      />
    ))
  }

  /**
   * 输入：PercentDialog 的差异字段 + 写回函数。
   * 输出：无。
   * 预期：共用当前窗口换算百分比上限与提示。
   */
  const openPercentField = (input: {
    readonly title: string
    readonly hint: string
    readonly initial: number
    readonly apply: (draft: Settings, value: number) => void
  }): void => {
    const window = currentWindow()
    props.context.ui.dialog.show(() => (
      <PercentDialog
        context={props.context}
        copy={copy()}
        title={input.title}
        hint={input.hint}
        invalid={copy().settings.summaryPercentInvalid}
        initial={input.initial}
        windowTokens={window}
        minPercent={1}
        maxPercent={maxSummaryPercent(window)}
        onConfirm={(next) => {
          void props.updateSettings((draft) => {
            input.apply(draft, next)
          })
        }}
      />
    ))
  }

  const openNudge = (): void => {
    openTokenField({
      title: copy().settings.nudgeGrowth,
      hint: copy().settings.nudgeGrowthHint,
      invalid: copy().settings.nudgeGrowthInvalid,
      placeholder: "50k",
      initial: props.settings.nudgeGrowthTokens === 0 ? "0" : formatTokens(props.settings.nudgeGrowthTokens),
      min: 0,
      max: MAX_NUDGE_GROWTH_TOKENS,
      allowZero: true,
      apply: (draft, value) => {
        draft.nudgeGrowthTokens = value
      },
    })
  }

  /** 输入：无；输出：无。预期：编辑全局默认的保留压缩块数，不设上下限，0 关闭保留区。 */
  const openRecentT1 = (): void => {
    props.context.ui.dialog.show(() => (
      <CountDialog
        context={props.context}
        copy={copy()}
        title={copy().settings.recentT1Blocks}
        hint={copy().settings.recentT1BlocksHint}
        invalid={copy().settings.recentT1BlocksInvalid}
        initial={props.settings.recentT1Blocks.toString()}
        onConfirm={(value) => {
          void props.updateSettings((draft) => {
            draft.recentT1Blocks = value
          })
        }}
      />
    ))
  }

  const openCacheDropsThreshold = (): void => {
    openTokenField({
      title: copy().settings.cacheDropsThreshold,
      hint: copy().settings.cacheDropsThresholdHint,
      invalid: copy().settings.cacheDropsThresholdInvalid,
      placeholder: "10",
      initial: props.settings.cacheDropsThreshold.toString(),
      min: MIN_CACHE_DROPS_THRESHOLD,
      max: MAX_CACHE_DROPS_THRESHOLD,
      apply: (draft, value) => {
        draft.cacheDropsThreshold = value
      },
    })
  }

  const openCacheDropsMaxRecords = (): void => {
    openTokenField({
      title: copy().settings.cacheDropsMaxRecords,
      hint: copy().settings.cacheDropsMaxRecordsHint,
      invalid: copy().settings.cacheDropsMaxRecordsInvalid,
      placeholder: "100",
      initial: props.settings.cacheDropsMaxRecords.toString(),
      min: MIN_CACHE_DROPS_MAX_RECORDS,
      max: MAX_CACHE_DROPS_MAX_RECORDS,
      apply: (draft, value) => {
        draft.cacheDropsMaxRecords = value
      },
    })
  }

  const openThreshold = (): void => {
    props.context.ui.dialog.show(() => (
      <ThresholdDialog
        context={props.context}
        copy={copy()}
        initial={props.settings.triggerPercent.toString()}
        onConfirm={(value) => {
          void props.updateSettings((draft) => {
            draft.triggerPercent = value
          })
        }}
      />
    ))
  }

  const openLocale = async (): Promise<void> => {
    const picked = await props.context.ui.dialog.select<LocaleSetting>({
      title: copy().settings.language,
      current: props.settings.locale,
      options: [
        { title: copy().settings.auto, value: "auto" },
        { title: copy().languages.zh, value: "zh" },
        { title: copy().languages.en, value: "en" },
      ],
    })
    if (picked === undefined) return
    await props.updateSettings((draft) => {
      draft.locale = picked
    })
  }

  const openSummaryBlock = (): void => {
    openPercentField({
      title: copy().settings.summaryBlockPercent,
      hint: copy().settings.summaryBlockPercentHint,
      initial: effectiveSummaryBlockPercent(props.settings),
      apply: (draft, value) => {
        draft.summaryBlockPercent = value
      },
    })
  }

  const openSummaryTotal = (): void => {
    openPercentField({
      title: copy().settings.summaryTotalPercent,
      hint: copy().settings.summaryTotalPercentHint,
      initial: effectiveSummaryTotalPercent(props.settings),
      apply: (draft, value) => {
        draft.summaryTotalPercent = value
      },
    })
  }

  const openSummaryLanguage = async (): Promise<void> => {
    const picked = await props.context.ui.dialog.select<SummaryLanguage>({
      title: copy().settings.summaryLanguage,
      current: effectiveSummaryLanguage(props.settings),
      options: [
        { title: copy().settings.auto, value: "auto" },
        { title: copy().languages.zh, value: "zh" },
        { title: copy().languages.en, value: "en" },
      ],
    })
    if (picked === undefined) return
    await props.updateSettings((draft) => {
      draft.summaryLanguage = picked
    })
  }

  const openSummaryFormat = async (): Promise<void> => {
    const picked = await props.context.ui.dialog.select<SummaryFormat>({
      title: copy().settings.summaryFormat,
      current: props.settings.summaryFormat,
      options: [
        { title: copy().settings.summaryFormatJson, value: "json" },
        { title: copy().settings.summaryFormatMarkdown, value: "markdown" },
        { title: copy().settings.summaryFormatBabel, value: "babel" },
      ],
    })
    if (picked === undefined) return
    await props.updateSettings((draft) => {
      draft.summaryFormat = picked
    })
  }

  const openBillingPlacement = async (): Promise<void> => {
    const picked = await props.context.ui.dialog.select<BillingGuardPlacement>({
      title: copy().settings.billingGuardPlacement,
      current: props.settings.billingGuardPlacement,
      options: [
        { title: copy().settings.billingGuardPlacementAuto, value: "auto" },
        { title: copy().settings.billingGuardPlacementSidebar, value: "sidebar" },
        { title: copy().settings.billingGuardPlacementFooter, value: "footer" },
        { title: copy().settings.billingGuardPlacementBoth, value: "both" },
      ],
    })
    if (picked === undefined) return
    await props.updateSettings((draft) => {
      draft.billingGuardPlacement = picked
    })
  }

  /** 输入：布尔设置键；输出：无；预期：翻转后重开菜单。 */
  const toggleSetting = async (key: ToggleSetting): Promise<void> => {
    await props.updateSettings((draft) => {
      draft[key] = !draft[key]
    })
  }

  const openDecompressInline = (): void => {
    openTokenField({
      title: copy().settings.decompressInlineMax,
      hint: copy().settings.decompressInlineMaxHint,
      invalid: copy().settings.decompressInlineMaxInvalid,
      placeholder: "10k",
      initial: formatTokens(effectiveDecompressInlineMax(props.settings)),
      min: MIN_DECOMPRESS_INLINE_MAX,
      max: MAX_DECOMPRESS_INLINE_MAX,
      apply: (draft, value) => {
        draft.decompressInlineMax = value
      },
    })
  }

  const openDecompressCap = (): void => {
    openTokenField({
      title: copy().settings.decompressTempCap,
      hint: copy().settings.decompressTempCapHint,
      invalid: copy().settings.decompressTempCapInvalid,
      placeholder: "50",
      initial: effectiveDecompressTempCap(props.settings).toString(),
      min: MIN_DECOMPRESS_TEMP_CAP,
      max: MAX_DECOMPRESS_TEMP_CAP,
      apply: (draft, value) => {
        draft.decompressTempCap = value
      },
    })
  }

  const openDecompressMaxAge = (): void => {
    openTokenField({
      title: copy().settings.decompressTempMaxAgeHours,
      hint: copy().settings.decompressTempMaxAgeHoursHint,
      invalid: copy().settings.decompressTempMaxAgeHoursInvalid,
      placeholder: "24",
      initial: effectiveDecompressTempMaxAgeHours(props.settings).toString(),
      min: MIN_DECOMPRESS_TEMP_MAX_AGE_HOURS,
      max: MAX_DECOMPRESS_TEMP_MAX_AGE_HOURS,
      apply: (draft, value) => {
        draft.decompressTempMaxAgeHours = value
      },
    })
  }

  return {
    toggleSetting,
    openThreshold,
    openNudge,
    openSummaryBlock,
    openSummaryTotal,
    openSummaryLanguage,
    openSummaryFormat,
    openCacheDropsThreshold,
    openCacheDropsMaxRecords,
    openRecentT1,
    openDecompressInline,
    openDecompressCap,
    openDecompressMaxAge,
    openLocale,
    openBillingPlacement,
  }
}
