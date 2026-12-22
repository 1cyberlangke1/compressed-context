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
  readonly command: {
    readonly title: string
    readonly description: string
    readonly group: string
  }
  readonly update: {
    readonly title: string
    readonly upToDate: string
    readonly failed: string
    readonly updateNow: string
    readonly cancel: string
    readonly confirm: (currentVersion: string, latestVersion: string) => string
    readonly running: string
    readonly succeeded: string
    readonly runFailed: string
  }
  readonly progress: {
    readonly compacting: string
    readonly rawSource: string
    readonly migrating: string
    readonly groups: {
      readonly compaction: string
      readonly indexing: string
      readonly model: string
      readonly migration: string
      readonly search: string
    }
    readonly migrationDialogTitle: string
    readonly migrationDialogBody: (total: number) => string
    readonly migrationDialogOk: string
  }
  readonly nativeCompaction: {
    readonly title: string
    readonly disable: string
    readonly keep: string
    readonly dismiss: string
    readonly disabled: string
    readonly unknownError: string
    readonly writeFailed: (error: string) => string
  }
  /** 摘要块编辑器：服务端只回原因码，文案全部在这里。 */
  readonly blockEditor: {
    readonly title: string
    readonly save: string
    readonly cancel: string
    readonly saved: string
    readonly hint: string
    readonly modeTail: string
    readonly modeInplace: string
    readonly pendingBadge: string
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
    readonly limitCapped: (requested: string, actual: string) => string
    readonly threshold: string
    readonly nudgeGrowth: string
    readonly summaryBlockPercent: string
    readonly summaryTotalPercent: string
    readonly recentT1Blocks: string
    readonly summaryLanguage: string
    readonly summaryFormat: string
    readonly summaryFormatJson: string
    readonly summaryFormatBabel: string
    readonly autoCompress: string
    readonly enableCompressTool: string
    readonly enableSearchContextTool: string
    readonly searchSemanticEnabled: string
    readonly searchSemanticEndpointMode: string
    readonly searchSemanticEndpointAuto: string
    readonly searchSemanticEndpointHuggingFace: string
    readonly searchSemanticEndpointHfMirror: string
    readonly searchSemanticEndpointCustom: string
    readonly searchSemanticEndpointUrl: string
    readonly searchSemanticEndpointUrlEmpty: string
    readonly searchSemanticEndpointUrlInvalid: string
    readonly searchDefaultSort: string
    readonly searchSortNewest: string
    readonly searchSortRelevance: string
    readonly showTimeline: string
    readonly showBlockTokens: string
    readonly showCacheChart: string
    readonly showCacheLog: string
    readonly showCompactionProgress: string
    readonly showBackgroundProgress: string
    readonly showSummaries: string
    readonly categories: {
      readonly compression: string
      readonly summary: string
      readonly panel: string
    }
    readonly scopeGlobal: string
    readonly toolsHeader: string
    /** 侧栏与缓存突变图标图例（自解释 emoji 含义）。 */
    readonly sidebarLegend: string
    readonly dropsLegend: string
    readonly footerHint: string
    readonly footerHintEditing: string
    readonly footerHintPicker: string
    readonly searchPlaceholder: string
    readonly invalidInput: string
    readonly notLoaded: string
    readonly writeFailed: string
    readonly modelCurrent: string
    readonly modelPicker: string
    readonly modelPickerHint: string
    readonly modelPickerNameOnly: (providers: number) => string
    readonly modelScopeTitle: string
    readonly modelScopeExact: (label: string) => string
    readonly modelScopeAll: (id: string, providers: number) => string
    readonly modelConfigured: string
    readonly decompressInlineMax: string
    readonly decompressTempCap: string
    readonly decompressTempMaxAgeHours: string
    readonly decompressShowTokens: string
    readonly cacheDropsEnabled: string
    readonly cacheDropsShow: string
    readonly cacheDropsThreshold: string
    readonly cacheDropsMaxRecords: string
    readonly cacheDropsIgnoreAppend: string
    readonly language: string
    readonly auto: string
    readonly off: string
    readonly keymap: {
      readonly group: string
      readonly up: string
      readonly down: string
      readonly adjustDown: string
      readonly adjustUp: string
      readonly toggle: string
      readonly activate: string
      readonly reset: string
      readonly nextTab: string
      readonly prevTab: string
      readonly prevScope: string
      readonly nextScope: string
      readonly update: string
      readonly close: string
      readonly commit: string
      readonly cancelEdit: string
      readonly pickerUp: string
      readonly pickerDown: string
      readonly pickerSelect: string
      readonly pickerClose: string
    }
  }
  readonly modelPanel: {
    readonly noModel: string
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
  readonly dialog: {
    readonly selectHint: string
    readonly confirmHint: string
    readonly alertHint: string
    readonly ok: string
    readonly cancel: string
    readonly emptySearch: string
    readonly keymap: {
      readonly group: string
      readonly up: string
      readonly down: string
      readonly select: string
      readonly prev: string
      readonly next: string
      readonly toggle: string
      readonly confirm: string
      readonly ok: string
      readonly cancel: string
      readonly close: string
    }
  }
}
