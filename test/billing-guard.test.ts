/**
 * 计费守护纯逻辑测试：规则声明/校验/合并、时间窗倒计时、悬崖判定、缓存 TTL、
 * 缓存丢失警告、响应式布局决议、设置整链与显示宽度。
 *
 * 输入：构造的规则、时刻、模型与锚点。
 * 输出：`evaluateBillingGuard` 等纯函数的结构化结果。
 * 预期：坏用户规则整份回退内置规则；DeepSeek 窗口按 UTC 16:30–00:30 判定；
 *       悬崖在 90% 阈值起 approaching、达到阈值起 crossed；
 *       TTL 按锚点到期算剩余秒；警告按严重度排序；布局在 100/60/40 列逐级降级。
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  evaluateBillingGuard,
  formatBillingClock,
  formatBillingDuration,
  isInBillingWindow,
  resolveBillingLayout,
} from "../src/shared/billing-guard.ts"
import {
  BUILTIN_BILLING_RULES,
  billingRulesPath,
  defineBillingRule,
  loadBillingRules,
  mergeBillingRules,
  parseBillingRules,
  parseBillingRulesJson,
  type BillingRule,
} from "../src/shared/billing-rules.ts"
import { displayWidth, padEndDisplayWidth, truncateDisplayWidth } from "../src/shared/display-width.ts"
import { DEFAULT_SETTINGS, normalizeSettings } from "../src/shared/settings.ts"
import { parseServerSettings, DEFAULT_SERVER_SETTINGS } from "../src/compression/settings.ts"

const tempDirs: string[] = []

/** 输入：无；输出：新建的临时目录路径（测试结束统一删除）。 */
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "billing-guard-"))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

/** DeepSeek 窗口：UTC 16:30–00:30（北京时间 00:30–08:30）。 */
const DEEPSEEK_WINDOW = { startMinuteUtc: 16 * 60 + 30, endMinuteUtc: 30, label: "off-peak" as const }

describe("时间窗判定（UTC 跨午夜）", () => {
  it("窗口内含起止边界：16:30 算窗内、00:29 算窗内、00:30 不算", () => {
    expect(isInBillingWindow(Date.UTC(2026, 0, 1, 16, 30), DEEPSEEK_WINDOW)).toBe(true)
    expect(isInBillingWindow(Date.UTC(2026, 0, 2, 0, 29), DEEPSEEK_WINDOW)).toBe(true)
    expect(isInBillingWindow(Date.UTC(2026, 0, 2, 0, 30), DEEPSEEK_WINDOW)).toBe(false)
    expect(isInBillingWindow(Date.UTC(2026, 0, 1, 12, 0), DEEPSEEK_WINDOW)).toBe(false)
    expect(isInBillingWindow(Date.UTC(2026, 0, 1, 23, 59), DEEPSEEK_WINDOW)).toBe(true)
  })

  it("评估输出当前标签与下一次切换倒计时秒数", () => {
    const model = { providerID: "deepseek", id: "deepseek-chat" }
    const inside = evaluateBillingGuard({ now: Date.UTC(2026, 0, 1, 17, 0), model })
    const insideState = inside.timeWindows[0]
    expect(insideState?.inWindow).toBe(true)
    expect(insideState?.windowLabel).toBe("off-peak")
    // 17:00 距 00:30 还有 7.5 小时 = 27000 秒。
    expect(insideState?.secondsToNextTransition).toBe(27_000)
    expect(insideState?.nextTransitionAt).toBe(Date.UTC(2026, 0, 2, 0, 30))

    const outside = evaluateBillingGuard({ now: Date.UTC(2026, 0, 1, 12, 0), model })
    const outsideState = outside.timeWindows[0]
    expect(outsideState?.inWindow).toBe(false)
    expect(outsideState?.windowLabel).toBeUndefined()
    // 12:00 距 16:30 还有 4.5 小时。
    expect(outsideState?.secondsToNextTransition).toBe(16_200)
  })

  it("别的提供商不命中 DeepSeek 时间窗规则", () => {
    const state = evaluateBillingGuard({
      now: Date.UTC(2026, 0, 1, 17, 0),
      model: { providerID: "openai", id: "gpt-5" },
    })
    expect(state.timeWindows).toEqual([])
  })

  it("时长与时钟格式化", () => {
    expect(formatBillingDuration(45)).toBe("45s")
    expect(formatBillingDuration(12 * 60)).toBe("12m")
    expect(formatBillingDuration(2 * 3600 + 5 * 60)).toBe("2h05m")
    expect(formatBillingDuration(-10)).toBe("0s")
    expect(formatBillingClock(0)).toBe("00:00")
    expect(formatBillingClock(61)).toBe("01:01")
    expect(formatBillingClock(3661)).toBe("61:01")
  })
})

describe("长上下文悬崖", () => {
  const claude = { providerID: "anthropic", id: "claude-sonnet-4" }

  it("90% 起 approaching、达到阈值 crossed，nearest 优先已跨者", () => {
    const near = evaluateBillingGuard({ now: 0, model: claude, estimatedTokens: 190_000 })
    expect(near.nearestCliff?.status).toBe("approaching")
    expect(near.nearestCliff?.remainingTokens).toBe(10_000)
    expect(near.warnings.map((warning) => warning.kind)).toContain("cliff-approaching")

    const over = evaluateBillingGuard({ now: 0, model: claude, estimatedTokens: 210_000 })
    expect(over.nearestCliff?.status).toBe("crossed")
    expect(over.nearestCliff?.remainingTokens).toBe(-10_000)
    expect(over.warnings[0]?.kind).toBe("cliff-crossed")
  })

  it("GPT 128k 悬崖按模型名命中；未命中的模型没有悬崖", () => {
    const gpt = evaluateBillingGuard({
      now: 0,
      model: { providerID: "openai", id: "gpt-5" },
      estimatedTokens: 128_000,
    })
    expect(gpt.nearestCliff?.thresholdTokens).toBe(128_000)
    expect(gpt.nearestCliff?.status).toBe("crossed")

    const other = evaluateBillingGuard({
      now: 0,
      model: { providerID: "acme", id: "other-1" },
      estimatedTokens: 1_000_000,
    })
    expect(other.cliffs).toEqual([])
    expect(other.nearestCliff).toBeUndefined()
  })

  it("估算非法（NaN/负数/缺失）按 0 处理，不误报悬崖", () => {
    for (const estimatedTokens of [Number.NaN, -5, undefined]) {
      const state = evaluateBillingGuard({ now: 0, model: claude, estimatedTokens })
      expect(state.nearestCliff?.estimatedTokens).toBe(0)
      expect(state.nearestCliff?.status).toBe("ok")
    }
  })
})

describe("缓存 TTL", () => {
  const at = Date.UTC(2026, 0, 1, 12, 0, 0)
  const anthropic = { providerID: "anthropic", id: "claude-sonnet-4" }

  it("按锚点 + 规则 TTL 算剩余：充裕、临期、过期三态", () => {
    const ok = evaluateBillingGuard({ now: at + 100_000, model: anthropic, cacheAnchors: [{ at }] })
    expect(ok.nearestCache?.ttlSeconds).toBe(300)
    expect(ok.nearestCache?.remainingSeconds).toBe(200)
    expect(ok.nearestCache?.status).toBe("ok")

    const soon = evaluateBillingGuard({ now: at + 250_000, model: anthropic, cacheAnchors: [{ at }] })
    expect(soon.nearestCache?.remainingSeconds).toBe(50)
    expect(soon.nearestCache?.status).toBe("expiring")
    expect(soon.warnings.map((warning) => warning.kind)).toContain("cache-expiring")

    const expired = evaluateBillingGuard({ now: at + 301_000, model: anthropic, cacheAnchors: [{ at }] })
    expect(expired.nearestCache?.remainingSeconds).toBe(-1)
    expect(expired.nearestCache?.status).toBe("expired")
    expect(expired.warnings[0]?.kind).toBe("cache-expired")
  })

  it("锚点自带 TTL（如 1 小时缓存）优先于规则 TTL", () => {
    const state = evaluateBillingGuard({
      now: at + 600_000,
      model: anthropic,
      cacheAnchors: [{ at, ttlSeconds: 3600 }],
    })
    expect(state.nearestCache?.ttlSeconds).toBe(3600)
    expect(state.nearestCache?.remainingSeconds).toBe(3000)
    expect(state.nearestCache?.status).toBe("ok")
  })

  it("多个锚点按到期升序，nearest 取最先到期者；坏锚点丢弃", () => {
    const state = evaluateBillingGuard({
      now: at,
      model: anthropic,
      cacheAnchors: [{ at: at + 100_000 }, { at }, { at: Number.NaN }],
    })
    expect(state.caches).toHaveLength(2)
    expect(state.nearestCache?.anchorAt).toBe(at)
  })
})

describe("缓存丢失警告与排序", () => {
  it("换模型报 model-switch，优先于前缀变化；同模型不报", () => {
    const switched = evaluateBillingGuard({
      now: 0,
      model: { providerID: "openai", id: "gpt-5" },
      previousModel: { providerID: "anthropic", id: "claude-sonnet-4" },
      prefixChanged: true,
    })
    expect(switched.cacheLoss).toBe("model-switch")

    const prefixOnly = evaluateBillingGuard({
      now: 0,
      model: { providerID: "openai", id: "gpt-5" },
      previousModel: { providerID: "openai", id: "gpt-5" },
      prefixChanged: true,
    })
    expect(prefixOnly.cacheLoss).toBe("prefix-change")

    const same = evaluateBillingGuard({
      now: 0,
      model: { providerID: "openai", id: "gpt-5" },
      previousModel: { providerID: "openai", id: "gpt-5" },
    })
    expect(same.cacheLoss).toBeUndefined()
  })

  it("warnings 按严重度：过期 > 已跨 > 丢失 > 临期 > 临近", () => {
    const at = 1_000_000
    const state = evaluateBillingGuard({
      now: at + 400_000,
      model: { providerID: "anthropic", id: "claude-sonnet-4" },
      estimatedTokens: 210_000,
      cacheAnchors: [{ at }],
      previousModel: { providerID: "openai", id: "gpt-5" },
    })
    expect(state.warnings.map((warning) => warning.kind)).toEqual([
      "cache-expired",
      "cliff-crossed",
      "model-switch",
    ])
  })

  it("关停（enabled:false）的规则不参与评估", () => {
    const rules: BillingRule[] = [
      defineBillingRule({
        id: "off-cliff",
        kind: "context-cliff",
        label: "Off",
        modelPattern: "claude*",
        thresholdTokens: 100_000,
        enabled: false,
      }),
    ]
    const state = evaluateBillingGuard({
      now: 0,
      model: { providerID: "anthropic", id: "claude-x" },
      estimatedTokens: 500_000,
      rules,
    })
    expect(state.cliffs).toEqual([])
  })
})

describe("规则声明、校验与用户文件合并", () => {
  it("defineBillingRule 冻结规则且拦下非法声明", () => {
    const rule = defineBillingRule({
      id: "x-cliff",
      kind: "context-cliff",
      label: "X",
      thresholdTokens: 100_000,
    })
    expect(Object.isFrozen(rule)).toBe(true)
    expect(() =>
      defineBillingRule({
        id: "bad",
        kind: "context-cliff",
        label: "Bad",
        thresholdTokens: 10,
      }),
    ).toThrow()
  })

  it("逐条校验：坏条目丢弃、好条目保留，顶层形状不对回空", () => {
    const parsed = parseBillingRules([
      { id: "ok", kind: "cache-ttl", label: "OK", ttlSeconds: 600 },
      { id: "", kind: "cache-ttl", label: "bad", ttlSeconds: 600 },
      { id: "bad-kind", kind: "nope", label: "bad" },
      { id: "bad-ttl", kind: "cache-ttl", label: "bad", ttlSeconds: -1 },
      "junk",
      null,
    ])
    expect(parsed.map((rule) => rule.id)).toEqual(["ok"])
    expect(parseBillingRules({ rules: [{ id: "a", kind: "cache-ttl", label: "A", ttlSeconds: 5 }] })).toHaveLength(1)
    expect(parseBillingRules(42)).toEqual([])
    expect(parseBillingRulesJson("{not json")).toEqual([])
    expect(parseBillingRulesJson(undefined)).toEqual([])
    expect(parseBillingRulesJson("[]")).toEqual([])
  })

  it("合并：同 id 原位替换、新 id 追加、用户内部重复以后者为准", () => {
    const claudeRule = BUILTIN_BILLING_RULES[1]
    if (claudeRule === undefined) throw new Error("builtin claude rule missing")
    const merged = mergeBillingRules(BUILTIN_BILLING_RULES, [
      { ...claudeRule, thresholdTokens: 250_000 } as BillingRule,
      defineBillingRule({ id: "custom-ttl", kind: "cache-ttl", label: "Custom", ttlSeconds: 120 }),
      defineBillingRule({ id: "custom-ttl", kind: "cache-ttl", label: "Custom2", ttlSeconds: 180 }),
    ])
    expect(merged).toHaveLength(BUILTIN_BILLING_RULES.length + 1)
    expect(merged[1]?.id).toBe("claude-long-context")
    const cliff = merged.find((rule) => rule.id === "claude-long-context")
    expect(cliff?.kind).toBe("context-cliff")
    if (cliff?.kind === "context-cliff") expect(cliff.thresholdTokens).toBe(250_000)
    const custom = merged.find((rule) => rule.id === "custom-ttl")
    expect(custom?.kind).toBe("cache-ttl")
    if (custom?.kind === "cache-ttl") expect(custom.ttlSeconds).toBe(180)
  })

  it("从配置目录加载用户规则：缺失回退内置，坏 JSON 回退内置，好文件合并生效", async () => {
    const dir = await tempDir()
    const missing = await loadBillingRules(dir)
    expect(missing.map((rule) => rule.id)).toEqual(BUILTIN_BILLING_RULES.map((rule) => rule.id))

    await writeFile(billingRulesPath(dir), "{broken json", "utf8")
    const broken = await loadBillingRules(dir)
    expect(broken.map((rule) => rule.id)).toEqual(BUILTIN_BILLING_RULES.map((rule) => rule.id))

    await writeFile(
      billingRulesPath(dir),
      JSON.stringify({
        rules: [
          { id: "claude-long-context", kind: "context-cliff", label: "Claude", modelPattern: "claude*", thresholdTokens: 300_000 },
          { id: "mine", kind: "cache-ttl", label: "Mine", provider: "acme", ttlSeconds: 900 },
          { id: "junk", kind: "nope" },
        ],
      }),
      "utf8",
    )
    const loaded = await loadBillingRules(dir)
    expect(await readFile(billingRulesPath(dir), "utf8")).toContain("claude-long-context")
    const cliff = loaded.find((rule) => rule.id === "claude-long-context")
    if (cliff?.kind === "context-cliff") expect(cliff.thresholdTokens).toBe(300_000)
    else throw new Error("cliff rule missing after merge")
    expect(loaded.some((rule) => rule.id === "mine")).toBe(true)
    expect(loaded.some((rule) => rule.id === "junk")).toBe(false)

    const state = evaluateBillingGuard({
      now: 0,
      model: { providerID: "acme", id: "x-1" },
      cacheAnchors: [{ at: 0 }],
      rules: loaded,
    })
    expect(state.nearestCache?.ttlSeconds).toBe(900)
  })
})

describe("响应式布局决议", () => {
  it("auto：宽屏且侧栏挂载走侧栏；侧栏未挂载或窄屏回退页脚", () => {
    expect(resolveBillingLayout("auto", 120, true)).toEqual({ sidebar: true, footer: false, tier: "full" })
    expect(resolveBillingLayout("auto", 120, false).footer).toBe(true)
    expect(resolveBillingLayout("auto", 99, true).footer).toBe(true)
    expect(resolveBillingLayout("auto", 99, true).tier).toBe("compact")
  })

  it("sidebar/footer/both 固定摆放不随宽度变化", () => {
    expect(resolveBillingLayout("sidebar", 30).sidebar).toBe(true)
    expect(resolveBillingLayout("sidebar", 30).footer).toBe(false)
    expect(resolveBillingLayout("footer", 140).footer).toBe(true)
    expect(resolveBillingLayout("footer", 140).sidebar).toBe(false)
    expect(resolveBillingLayout("both", 140)).toEqual({ sidebar: true, footer: true, tier: "full" })
  })

  it("档位逐级降级：100 full、60 compact、40 minimal、以下 micro；坏宽度按 full", () => {
    expect(resolveBillingLayout("both", 100).tier).toBe("full")
    expect(resolveBillingLayout("both", 60).tier).toBe("compact")
    expect(resolveBillingLayout("both", 59).tier).toBe("minimal")
    expect(resolveBillingLayout("both", 40).tier).toBe("minimal")
    expect(resolveBillingLayout("both", 39).tier).toBe("micro")
    expect(resolveBillingLayout("both", undefined).tier).toBe("full")
    expect(resolveBillingLayout("both", Number.NaN).tier).toBe("full")
  })
})

describe("设置整链（声明表 → 服务端严格解析 → 宽容归一化往返）", () => {
  it("默认值：开启 + auto，归一化往返保持，非法值回退默认", () => {
    expect(DEFAULT_SETTINGS.billingGuardEnabled).toBe(true)
    expect(DEFAULT_SETTINGS.billingGuardPlacement).toBe("auto")
    const roundtrip = normalizeSettings({ ...DEFAULT_SETTINGS, billingGuardEnabled: false, billingGuardPlacement: "footer" })
    expect(roundtrip.billingGuardEnabled).toBe(false)
    expect(roundtrip.billingGuardPlacement).toBe("footer")
    const junk = normalizeSettings({ billingGuardEnabled: "yes", billingGuardPlacement: "nowhere" })
    expect(junk.billingGuardEnabled).toBe(true)
    expect(junk.billingGuardPlacement).toBe("auto")
  })

  it("服务端严格解析接受合法摆放与开关、拒绝非法摆放", () => {
    const base: Record<string, unknown> = { ...DEFAULT_SERVER_SETTINGS }
    delete base["models"]
    expect(parseServerSettings({ ...base, billingGuardEnabled: false, billingGuardPlacement: "both" })).toMatchObject({
      billingGuardEnabled: false,
      billingGuardPlacement: "both",
    })
    expect(parseServerSettings({ ...base, billingGuardPlacement: "nowhere" })).toBeUndefined()
    expect(parseServerSettings({ ...base, billingGuardEnabled: 1 })).toBeUndefined()
  })
})

describe("显示宽度（CJK 安全）", () => {
  it("CJK 按 2 列、组合字符按 0 列计数", () => {
    expect(displayWidth("计费守护")).toBe(8)
    expect(displayWidth("abc")).toBe(3)
    expect(displayWidth("a")).toBe(1)
    expect(displayWidth("é")).toBe(1)
    expect(displayWidth("`")).toBe(1)
  })

  it("截断不切断双宽字符半边，超长以省略号收尾", () => {
    const truncated = truncateDisplayWidth("计费守护计费守护", 9)
    expect(displayWidth(truncated)).toBeLessThanOrEqual(9)
    expect(truncated.endsWith("…")).toBe(true)
    expect(truncateDisplayWidth("短", 10)).toBe("短")
    expect(truncateDisplayWidth("anything", 0)).toBe("")
    expect(truncateDisplayWidth("anything", 1)).toBe("…")
  })

  it("补齐按显示列宽而不是码点数", () => {
    expect(displayWidth(padEndDisplayWidth("计费", 6))).toBe(6)
    expect(padEndDisplayWidth("已超长长长", 2)).toBe("已超长长长")
  })
})
