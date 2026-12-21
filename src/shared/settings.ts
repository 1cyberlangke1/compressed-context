/**
 * TUI 面板设置（薄 barrel：实现已拆分，公开接口不变）。
 *
 * 输入：调用方现有的 `from "./settings.ts"` 导入不受影响。
 * 输出：原公开符号与类型，并再导出声明工具包的派生接口。
 * 预期：行为零变化；实现分在 `schema-kit.ts`（声明表与派生工具）、
 *       `settings-types.ts`（派生结构类型）、`settings-defaults.ts`（派生常量）、
 *       `settings-parse.ts`（输入清洗与百分比 / token 解析）、`settings-normalize.ts`
 *       （旧数据迁移与合法化）、`settings-resolve.ts`（按模型生效解析）。
 *       设置存在 TUI 自己的 storage 里，优先级：UI 改过的值 >
 *       插件 options 给的初始值 > 内置默认；摘要上限按窗口百分比存储。
 */


export type {
  LocaleSetting,
  SummaryLanguage,
  SummaryFormat,
  ContextLimit,
  CompressionSettings,
  ModelOverrideField,
  ModelOverride,
  ScopedSettings,
  ModelIdentity,
  Settings,
} from "./settings-types.ts"

export {
  SUMMARY_LANGUAGES,
  MODEL_OVERRIDE_FIELDS,
} from "./settings-types.ts"

export {
  MIN_SUMMARY_BLOCK_CHARS,
  DEFAULT_SUMMARY_BLOCK_CHARS,
  DEFAULT_SUMMARY_TOTAL_CHARS,
  MIN_SUMMARY_PERCENT,
  MAX_SUMMARY_PERCENT,
  SUMMARY_WINDOW_RESERVE,
  MIN_TRIGGER_PERCENT,
  MAX_TRIGGER_PERCENT,
  MAX_NUDGE_GROWTH_TOKENS,
  MIN_CONTEXT_LIMIT,
  MAX_CONTEXT_LIMIT,
  MIN_DECOMPRESS_INLINE_MAX,
  MAX_DECOMPRESS_INLINE_MAX,
  MIN_DECOMPRESS_TEMP_CAP,
  MAX_DECOMPRESS_TEMP_CAP,
  MIN_DECOMPRESS_TEMP_MAX_AGE_HOURS,
  MAX_DECOMPRESS_TEMP_MAX_AGE_HOURS,
  MIN_CACHE_DROPS_THRESHOLD,
  MAX_CACHE_DROPS_THRESHOLD,
  MIN_CACHE_DROPS_MAX_RECORDS,
  MAX_CACHE_DROPS_MAX_RECORDS,
  DEFAULT_SETTINGS,
} from "./settings-defaults.ts"

export {
  isSummaryLanguage,
  readSummaryPercent,
  parseSummaryPercent,
  percentToChars,
  maxSummaryPercent,
  parseTokenCount,
  parseTokenLimit,
  sanitizeLimitInput,
} from "./settings-parse.ts"

export {
  normalizeModelOverride,
  normalizeModelOverrides,
  normalizeSettings,
  initialSettings,
} from "./settings-normalize.ts"

export {
  resolveForModel,
  pruneModelOverride,
  triggerTokens,
  effectiveSummaryBlockPercent,
  effectiveSummaryTotalPercent,
  effectiveSummaryLanguage,
  effectiveDecompressInlineMax,
  effectiveDecompressTempCap,
  effectiveDecompressTempMaxAgeHours,
  resolveSummaryLimits,
  localeArgument,
} from "./settings-resolve.ts"

export {
  SETTINGS_SPEC,
  SERVER_SETTINGS_SPEC,
  MODEL_OVERRIDE_SPEC,
  CONTEXT_LIMIT_SETTING,
  parseTokenText,
  settingsDefaults,
  normalizeRecord,
  parseStrictRecord,
  settingsPropertiesJson,
} from "./schema-kit.ts"

export type { AnySettingDef } from "./schema-kit.ts"
