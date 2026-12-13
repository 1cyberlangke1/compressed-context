import type { CategoryKey } from "../shared/stats.ts"

/**
 * 面板文案。
 *
 * 源码里只引用键名，所有用户可见文字都来自语言文件。
 */
export interface Messages {
  readonly title: string
  readonly labels: Readonly<Record<CategoryKey, string>>
  readonly approximate: string
  readonly cacheTitle: string
  readonly cacheChart: string
  readonly cacheLog: string
  readonly cacheInput: string
  readonly cacheOutput: string
  readonly cacheCached: string
  readonly cacheHit: string
  readonly summariesTitle: string
  /** 合并来源：按连续段分组的紧凑文本（如 #b34…#b50 + #b52…#b77）。 */
  readonly mergedJoined: (ids: string) => string
  /** 缓存突变分区与面板文案。 */
  readonly drops: {
    readonly title: string
    readonly panelTitle: string
    readonly more: (count: number) => string
    readonly empty: string
    readonly break: string
    readonly prev: string
    readonly cur: string
    /** 火花线右侧的时序说明。 */
    readonly spark: string
    /** 弹窗底部操作提示。 */
    readonly footer: string
    /** 右上角关闭按钮文案。 */
    readonly closeLabel: string
    /** 不在会话里时命令的提示。 */
    readonly noSession: string
    readonly command: {
      readonly title: string
      readonly description: string
      readonly group: string
    }
    readonly kind: {
      readonly primary: string
      readonly compaction: string
      readonly title: string
      readonly generate: string
      readonly unknown: string
    }
    readonly structure: string
    readonly truncated: string
    readonly noBreak: string
    /** 只追加时展示的后缀标题。 */
    readonly appended: string
    /** 结构树叶子原文弹窗标题。 */
    readonly nodeTitle: string
    /** 完整对比子界面。 */
    readonly compareTitle: string
    readonly openCompare: string
    /** 对比两栏的表头。 */
    readonly prevColumn: string
    readonly curColumn: string
    readonly fileMissing: string
    readonly loading: string
    readonly chars: (value: string) => string
    readonly cause: {
      readonly system: string
      readonly tools: string
      readonly params: string
      readonly history: string
      readonly window: string
      readonly append: string
      readonly none: string
      readonly unknown: string
    }
    /** 侧栏与列表用的紧凑图标；正文描述仍走 cause。 */
    readonly causeIcon: {
      readonly system: string
      readonly tools: string
      readonly params: string
      readonly history: string
      readonly window: string
      readonly append: string
      readonly none: string
      readonly unknown: string
    }
  }
  readonly noData: string
  /** 计费守护：费率时段、长上下文悬崖、缓存 TTL 与缓存丢失警告。 */
  readonly billing: {
    readonly title: string
    /** 窗内标签（低谷/高峰）+ 规则名。 */
    readonly offPeak: (label: string) => string
    readonly peak: (label: string) => string
    /** 窗外标签 + 规则名。 */
    readonly standard: (label: string) => string
    /** 距离下一次费率切换的倒计时（已格式化时长）。 */
    readonly rateIn: (duration: string) => string
    /** 悬崖未接近：规则名 + 当前估算 / 阈值。 */
    readonly cliffOk: (label: string, estimated: string, threshold: string) => string
    /** 悬崖临近：当前估算 / 阈值。 */
    readonly cliffApproaching: (estimated: string, threshold: string) => string
    /** 悬崖已跨：当前估算 / 阈值。 */
    readonly cliffCrossed: (estimated: string, threshold: string) => string
    /** 缓存剩余：时钟文本。 */
    readonly cacheLeft: (clock: string) => string
    readonly cacheExpiring: (clock: string) => string
    readonly cacheExpired: string
    readonly modelSwitched: string
    readonly prefixChanged: string
    /** 紧凑条短标签：悬崖已跨。 */
    readonly shortCliff: string
    readonly shortCache: string
  }
  readonly command: {
    readonly title: string
    readonly description: string
    readonly group: string
  }
  readonly update: {
    readonly checkUpdates: string
    readonly title: string
    readonly latestFooter: (version: string) => string
    readonly upToDate: string
    readonly failed: string
    readonly updateNow: string
    readonly cancel: string
    readonly confirm: (currentVersion: string, latestVersion: string) => string
    readonly running: string
    readonly succeeded: string
    readonly runFailed: string
  }
  readonly nativeCompaction: {
    readonly title: string
    readonly disable: string
    readonly keep: string
    readonly dismiss: string
    readonly disabled: string
    readonly writeFailed: (error: string) => string
  }
  /** 摘要块编辑器：服务端只回原因码，文案全部在这里。 */
  readonly blockEditor: {
    readonly title: string
    readonly save: string
    readonly cancel: string
    readonly saved: string
    readonly hint: string
    readonly errors: {
      readonly compacting: string
      readonly nul: string
      readonly notFound: string
      readonly merged: string
      readonly stale: string
      readonly legacyJson: string
      readonly badHeader: string
      readonly unknown: string
      readonly noSession: string
      readonly foreignSession: string
      readonly tooLong: (chars: string, max: string) => string
      readonly notSmaller: (tokens: string, source: string) => string
      readonly chainBudget: (tokens: string, budget: string) => string
    }
  }
  readonly settings: {
    readonly title: string
    readonly show: string
    readonly limit: string
    readonly limitAuto: string
    readonly limitCustom: string
    readonly limitHint: string
    readonly limitInvalid: string
    readonly limitPlaceholder: string
    readonly limitPreview: (value: string) => string
    readonly limitCapped: (requested: string, actual: string) => string
    readonly threshold: string
    readonly thresholdHint: string
    readonly thresholdInvalid: string
    readonly thresholdPreview: (value: string) => string
    readonly nudgeGrowth: string
    readonly nudgeGrowthHint: string
    readonly nudgeGrowthInvalid: string
    readonly summaryBlockPercent: string
    readonly summaryBlockPercentHint: string
    readonly summaryTotalPercent: string
    readonly summaryTotalPercentHint: string
    readonly recentT1Blocks: string
    readonly recentT1BlocksHint: string
    readonly recentT1BlocksInvalid: string
    readonly summaryPercentInvalid: string
    readonly windowKnown: (value: string) => string
    readonly windowUnknown: string
    readonly summaryLanguage: string
    readonly summaryFormat: string
    readonly summaryFormatJson: string
    readonly summaryFormatMarkdown: string
    readonly summaryFormatBabel: string
    readonly autoCompress: string
    readonly enableCompressTool: string
    readonly enableDecompressTool: string
    readonly enableCheckpointTreeTool: string
    readonly showTimeline: string
    readonly showBlockTokens: string
    readonly showCacheChart: string
    readonly showCacheLog: string
    readonly showSummaries: string
    readonly categories: {
      readonly defaults: string
      readonly summary: string
      readonly switches: string
      readonly decompress: string
      readonly interface: string
    }
    readonly sectionModel: string
    readonly modelCurrent: string
    readonly modelOverrides: string
    readonly modelsConfigured: (count: number) => string
    readonly modelPicker: string
    readonly modelPickerHint: string
    readonly modelPickerNameOnly: (providers: number) => string
    readonly modelScopeTitle: string
    readonly modelScopeExact: (label: string) => string
    readonly modelScopeAll: (id: string, providers: number) => string
    readonly overrideInherited: (value: string) => string
    readonly overrideSet: (value: string) => string
    readonly overrideAdd: string
    readonly overrideNone: string
    readonly overrideResetAll: string
    readonly overrideDelete: string
    readonly calibration: string
    readonly calibrationHint: string
    readonly calibrationInvalid: string
    readonly calibrationUnset: string
    readonly calibrationExactScope: string
    readonly calibrationModelScope: string
    readonly calibrationScopeUnset: string
    readonly calibrationResetExact: string
    readonly calibrationResetModel: string
    readonly calibrationBuckets: {
      readonly cjk: string
      readonly latin: string
      readonly other: string
      readonly num: string
      readonly ws: string
      readonly asciiPunct: string
      readonly punctRun: string
      readonly word2: string
      readonly word35: string
      readonly word68: string
      readonly longChars: string
      readonly camel: string
      readonly caps: string
    }
    readonly modelConfigured: string
    readonly overrideInheritAction: string
    readonly overrideCustom: string
    readonly decompressInlineMax: string
    readonly decompressInlineMaxHint: string
    readonly decompressInlineMaxInvalid: string
    readonly decompressTempCap: string
    readonly decompressTempCapHint: string
    readonly decompressTempCapInvalid: string
    readonly decompressTempMaxAgeHours: string
    readonly decompressTempMaxAgeHoursHint: string
    readonly decompressTempMaxAgeHoursInvalid: string
    readonly decompressShowTokens: string
    readonly cacheDropsEnabled: string
    readonly cacheDropsShow: string
    readonly cacheDropsThreshold: string
    readonly cacheDropsThresholdHint: string
    readonly cacheDropsThresholdInvalid: string
    readonly cacheDropsMaxRecords: string
    readonly cacheDropsMaxRecordsHint: string
    readonly cacheDropsMaxRecordsInvalid: string
    readonly cacheDropsIgnoreAppend: string
    readonly billingGuardEnabled: string
    readonly billingGuardPlacement: string
    readonly billingGuardPlacementAuto: string
    readonly billingGuardPlacementSidebar: string
    readonly billingGuardPlacementFooter: string
    readonly billingGuardPlacementBoth: string
    readonly submit: string
    readonly language: string
    readonly auto: string
    readonly on: string
    readonly off: string
  }
  readonly modelPanel: {
    readonly noModel: string
    readonly window: string
    readonly windowNative: (native: string) => string
    readonly windowUnknown: string
    readonly wrap: (value: string) => string
    readonly sourceGlobal: string
    readonly sourceName: string
    readonly sourceExact: string
    readonly icons: {
      readonly threshold: string
      readonly window: string
      readonly block: string
      readonly total: string
      readonly nudge: string
      readonly recent: string
      readonly calibration: string
    }
  }
  readonly languages: {
    readonly zh: string
    readonly en: string
  }
}

