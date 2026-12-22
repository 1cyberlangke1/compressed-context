/**
 * 架构契约测试：声明式扩展的护栏。
 *
 * 输入：`src/**` 源码与设置声明表、语言文件、特征注册表。
 * 输出：五组断言——i18n 叶子键对齐、声明模糊/往返不变式、注册表穷举对账、
 *       内核派生一致性、源码无循环依赖且分层干净。
 * 预期：新增设置字段、菜单动作、事件类型或槽位时，任何一处漏接（无归一化器、
 *       无菜单绑定、事件常量与分发不一致、跨层导入）都会在此变红，而不是静默失效。
 */

import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import { parseServerSettings, DEFAULT_SERVER_SETTINGS } from "../src/compression/settings.ts"
import { HANDLED_EVENT_TYPES, sessionEventsFeature } from "../src/compression/events/constants.ts"
import {
  KernelEventBus,
  createKernel,
  defineFeature,
  deriveHandledEventTypes,
  type Feature,
} from "../src/core/kernel.ts"
import { en } from "../src/i18n/en.ts"
import { resolveMessages } from "../src/i18n/index.ts"
import { zh } from "../src/i18n/zh.ts"
import {
  CONTEXT_LIMIT_SETTING,
  MODEL_OVERRIDE_FIELDS,
  MODEL_OVERRIDE_SPEC,
  SERVER_SETTINGS_SPEC,
  SETTINGS_SPEC,
  normalizeRecord,
  type AnySettingDef,
} from "../src/shared/schema-kit.ts"
import { ModelOverrideJson, SettingsProperties } from "../src/shared/rpc-settings.ts"
import { DEFAULT_SETTINGS, normalizeSettings } from "../src/shared/settings.ts"
import { SETTING_UI_BINDINGS } from "../src/tui/settings/bindings.ts"
import { ACTION_GROUPS, SETTINGS_ACTIONS } from "../src/tui/settings/actions.ts"
import { auditSettingsTabs, isFocusableRow } from "../src/tui/settings/kit-types.ts"
import { GLOBAL_SCOPE, buildSettingsTabs } from "../src/tui/settings/tabs.ts"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const srcRoot = join(repoRoot, "src")

/** 输入：任意嵌套对象；输出：点分隔的叶子键路径（函数也是叶子）。 */
function leafKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix]
  return Object.entries(value).flatMap(([key, child]) =>
    leafKeys(child, prefix === "" ? key : `${prefix}.${key}`),
  )
}

/** 输入：相对路径；输出：posix 风格相对 `src/` 的路径。 */
function posixRel(file: string): string {
  return relative(srcRoot, file).split(sep).join("/")
}

/** 输入：目录；输出：其下全部 `.ts/.tsx` 文件的 posix 相对路径（相对 `src/`）。 */
function collectSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectSourceFiles(full))
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      out.push(posixRel(full))
    }
  }
  return out.sort()
}

/** 输入：源码文本；输出：去掉纯类型导入后的文本。预期：循环依赖只按运行时边计算。 */
function stripTypeOnlyImports(source: string): string {
  return source
    .replaceAll(/import\s+type[\s\S]*?from\s+["'][^"']+["'];?/g, "")
    .replaceAll(/export\s+type[\s\S]*?from\s+["'][^"']+["'];?/g, "")
}

/** 输入：源码文本；输出：模块说明符列表（含动态 import）。 */
function moduleSpecifiers(source: string): string[] {
  const specifiers: string[] = []
  const pattern = /(?:from\s+|import\s+|import\s*\()\s*["']([^"']+)["']/g
  for (const match of source.matchAll(pattern)) {
    const specifier = match[1]
    if (specifier !== undefined) specifiers.push(specifier)
  }
  return specifiers
}

/** 输入：导入方相对路径 + 说明符；输出：解析到的相对路径，解析不到/裸说明符返回 undefined。 */
function resolveRelative(
  importerRel: string,
  specifier: string,
  fileSet: ReadonlySet<string>,
): string | undefined {
  if (!specifier.startsWith(".")) return undefined
  const base = join(dirname(importerRel), specifier).split(sep).join("/")
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (fileSet.has(candidate)) return candidate
  }
  return undefined
}

/** 输入：无；输出：`文件 → 运行时相对依赖` 邻接表（相对 `src/`）。 */
function runtimeGraph(): ReadonlyMap<string, readonly string[]> {
  const files = collectSourceFiles(srcRoot)
  const fileSet = new Set(files)
  const graph = new Map<string, readonly string[]>()
  for (const rel of files) {
    const source = stripTypeOnlyImports(readFileSync(join(srcRoot, rel), "utf8"))
    const deps: string[] = []
    for (const specifier of moduleSpecifiers(source)) {
      const resolved = resolveRelative(rel, specifier, fileSet)
      if (resolved !== undefined && resolved !== rel) deps.push(resolved)
    }
    graph.set(rel, deps)
  }
  return graph
}

/** 输入：任意值；输出：确定性种子随机数发生器（契约测试不许用真随机，否则 CI 偶发红不可复现）。 */
function seededRandom(seedStart: number): () => number {
  let seed = seedStart
  return () => {
    seed = (seed * 1103515245 + 12_345) & 0x7fff_ffff
    return seed / 0x7fff_ffff
  }
}

/** 声明表全部条目（键 + 声明）。 */
const SPEC_ENTRIES: readonly (readonly [string, AnySettingDef])[] = Object.entries(SETTINGS_SPEC)

/** 模糊输入池：合法值、边界值与各种非法形态都放进来。 */
const FUZZ_VALUES: readonly unknown[] = [
  undefined,
  null,
  true,
  false,
  0,
  1,
  -1,
  59.9,
  60,
  80,
  95,
  95.1,
  999,
  1_000,
  10,
  10.04,
  90,
  90.04,
  200_000,
  200_000.4,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  "auto",
  "zh",
  "fr",
  "markdown",
  "200k",
  "10",
  "",
  [],
  ["x"],
  {},
  { nested: 1 },
]

describe("i18n 字典叶子键对齐", () => {
  it("zh 与 en 递归叶子键集合完全一致", () => {
    expect(leafKeys(zh).sort()).toEqual(leafKeys(en).sort())
  })

  it("resolveMessages 两语种与字典叶子键一致", () => {
    expect(leafKeys(resolveMessages("zh-CN")).sort()).toEqual(leafKeys(zh).sort())
    expect(leafKeys(resolveMessages("en-US")).sort()).toEqual(leafKeys(en).sort())
  })
})

describe("SETTINGS_SPEC 模糊与往返不变式", () => {
  it("每条声明自带归一化器与守卫，默认值本身合法", () => {
    for (const [key, def] of SPEC_ENTRIES) {
      expect(typeof def.normalizeOptional, key).toBe("function")
      expect(typeof def.normalizeOrDefault, key).toBe("function")
      expect(typeof def.parseStrict, key).toBe("function")
      expect(typeof def.isValid, key).toBe("function")
      expect(def.isValid(def.defaultValue), key).toBe(true)
      expect(def.jsonSchema, key).toBeTypeOf("object")
    }
    expect(CONTEXT_LIMIT_SETTING.isValid(CONTEXT_LIMIT_SETTING.defaultValue)).toBe(true)
  })

  it("模糊输入下宽容归一化结果恒合法且幂等", () => {
    const rand = seededRandom(0x2f6e_2b1)
    for (const [key, def] of SPEC_ENTRIES) {
      const candidates: unknown[] = [...FUZZ_VALUES]
      for (let i = 0; i < 40; i += 1) {
        candidates.push(Math.round((rand() - 0.2) * 300_000))
        candidates.push(rand() > 0.5 ? "200k" : "junk")
      }
      for (const candidate of candidates) {
        const normalized = def.normalizeOrDefault(candidate)
        expect(def.isValid(normalized), `${key}: ${String(candidate)}`).toBe(true)
        expect(def.normalizeOrDefault(normalized), `${key} 幂等`).toEqual(normalized)
        const optional = def.normalizeOptional(candidate)
        if (optional !== undefined) {
          expect(def.isValid(optional), `${key} optional: ${String(candidate)}`).toBe(true)
        }
      }
    }
  })

  it("整表往返：normalizeSettings 对任意垃圾记录幂等且逐字段合法", () => {
    const rand = seededRandom(0x1234_5678)
    for (let round = 0; round < 25; round += 1) {
      const junk: Record<string, unknown> = {}
      for (const [key] of SPEC_ENTRIES) {
        junk[key] = FUZZ_VALUES[Math.floor(rand() * FUZZ_VALUES.length)]
      }
      junk["models"] = { m: { triggerPercent: 88, bogus: 1 }, "": { triggerPercent: 70 } }
      junk["contextLimit"] = 123
      const once = normalizeSettings(junk)
      const twice = normalizeSettings({ ...once })
      expect(twice).toEqual(once)
      expect("contextLimit" in once).toBe(false)
      for (const [key, def] of SPEC_ENTRIES) {
        expect(def.isValid(once[key as keyof typeof once]), key).toBe(true)
      }
    }
  })

  it("normalizeRecord 与 normalizeSettings 对声明字段的默认填充一致", () => {
    const fromRecord = normalizeRecord(SETTINGS_SPEC, {})
    const defaults = normalizeSettings({})
    const { models, ...rest } = defaults
    expect(models).toEqual({})
    expect(fromRecord).toEqual(rest)
  })

  it("服务端严格解析：逐字段越界/错类型一律拒绝，合法边界保留", () => {
    const base: Record<string, unknown> = { ...DEFAULT_SERVER_SETTINGS }
    delete base["models"]
    expect(parseServerSettings({ ...base })).toEqual(DEFAULT_SERVER_SETTINGS)
    for (const [key, def] of Object.entries(SERVER_SETTINGS_SPEC)) {
      const invalid: unknown[] =
        def.kind === "boolean"
          ? ["yes", 1, null]
          : def.kind === "enum"
            ? ["fr", 42, null]
            : def.kind === "string"
              ? [123, null, "ftp://invalid.example"]
              : def.kind === "number"
                ? ["2", null, Number.NaN]
                : [
                    def.min !== undefined ? def.min - 1 : -1,
                    def.max !== undefined ? def.max + 1 : -1,
                    "80",
                    null,
                    Number.NaN,
                  ]
      for (const bad of invalid) {
        expect(parseServerSettings({ ...base, [key]: bad }), `${key}=${String(bad)}`).toBeUndefined()
      }
      if (def.min !== undefined && def.max !== undefined) {
        const atMin = parseServerSettings({ ...base, [key]: def.min }) as Record<string, unknown> | undefined
        const atMax = parseServerSettings({ ...base, [key]: def.max }) as Record<string, unknown> | undefined
        expect(atMin?.[key]).toBeDefined()
        expect(atMax?.[key]).toBeDefined()
      }
    }
    // triggerPercent 是唯一必填字段：缺失整份拒绝。
    const withoutTrigger: Record<string, unknown> = { ...base }
    delete withoutTrigger["triggerPercent"]
    expect(parseServerSettings(withoutTrigger)).toBeUndefined()
    // 往返：解析结果再解析保持不变。
    const parsed = parseServerSettings({ ...base })
    expect(parseServerSettings({ ...(parsed as Record<string, unknown>) })).toEqual(parsed)
  })

  it("旧全局 contextLimit 不进服务端解析也不让整份设置失效", () => {
    expect(parseServerSettings({ triggerPercent: 80, contextLimit: "nope" })).toBeDefined()
    expect(parseServerSettings({ triggerPercent: 80, contextLimit: 49_999 })).toBeDefined()
  })
})

describe("注册表穷举对账", () => {
  it("声明表键集 == DEFAULT_SETTINGS 键集（除 models 容器）", () => {
    const specKeys = SPEC_ENTRIES.map(([key]) => key).sort()
    const settingsKeys = Object.keys(DEFAULT_SETTINGS)
      .filter((key) => key !== "models")
      .sort()
    expect(specKeys).toEqual(settingsKeys)
  })

  it("服务端声明表 == 全表里 server:true 的字段", () => {
    const expected = SPEC_ENTRIES.filter(([, def]) => def.server)
      .map(([key]) => key)
      .sort()
    expect(Object.keys(SERVER_SETTINGS_SPEC).sort()).toEqual(expected)
  })

  it("覆盖声明表 == 全表里 modelOverride:true 的字段 + contextLimit，字段列表同序", () => {
    const expected = ["contextLimit", ...SPEC_ENTRIES.filter(([, def]) => def.modelOverride).map(([key]) => key)]
    expect(Object.keys(MODEL_OVERRIDE_SPEC)).toEqual(expected)
    expect([...MODEL_OVERRIDE_FIELDS]).toEqual(expected)
    for (const key of expected) {
      const def = MODEL_OVERRIDE_SPEC[key as keyof typeof MODEL_OVERRIDE_SPEC]
      expect(def.modelOverride, key).toBe(true)
      expect(typeof def.normalizeOptional, key).toBe("function")
    }
  })

  it("RPC 属性表与声明同源：全局无 contextLimit，覆盖表恰是覆盖字段", () => {
    expect(Object.keys(SettingsProperties).sort()).toEqual(
      [...SPEC_ENTRIES.map(([key]) => key), "models"].sort(),
    )
    expect("contextLimit" in SettingsProperties).toBe(false)
    expect(Object.keys(ModelOverrideJson.properties).sort()).toEqual(
      Object.keys(MODEL_OVERRIDE_SPEC).sort(),
    )
  })

  it("菜单绑定与声明、动作表三方对账", () => {
    const settingsKeys = Object.keys(DEFAULT_SETTINGS).sort()
    expect(Object.keys(SETTING_UI_BINDINGS).sort()).toEqual(settingsKeys)
    const boundActions: string[] = []
    for (const [key, binding] of Object.entries(SETTING_UI_BINDINGS)) {
      if (binding.kind === "action") {
        boundActions.push(binding.action)
        const def = SETTINGS_SPEC[key as keyof typeof SETTINGS_SPEC]
        expect(def.action, key).toBe(binding.action)
        expect(def.group, key).toBe(ACTION_GROUPS[binding.action])
      } else if (binding.kind === "ui-state") {
        expect(binding.reason.trim().length, key).toBeGreaterThan(0)
        const def = SETTINGS_SPEC[key as keyof typeof SETTINGS_SPEC]
        expect(def.uiStateReason, key).toBe(binding.reason)
      } else {
        expect(key).toBe("models")
      }
    }
    expect(new Set(boundActions)).toEqual(new Set(SETTINGS_ACTIONS))
    expect(boundActions).toHaveLength(SETTINGS_ACTIONS.length)
    // 每条动作恰由一条声明提供（双向一致，不多不少）。
    const declaredActions = SPEC_ENTRIES.map(([, def]) => def.action).filter((a) => a !== undefined)
    expect(new Set(declaredActions)).toEqual(new Set(SETTINGS_ACTIONS))
    expect(declaredActions).toHaveLength(SETTINGS_ACTIONS.length)
  })

  it("菜单分页与动作表完全一致且通过防呆静态审计", () => {
    for (const locale of ["zh", "en"] as const) {
      const copy = resolveMessages(locale)
      const tabs = buildSettingsTabs({
        settings: DEFAULT_SETTINGS,
        copy,
        scope: GLOBAL_SCOPE,
        windowTokens: undefined,
        updateSettings: () => Promise.resolve(),
      })
      const interactiveIds = tabs.flatMap((tab) =>
        tab.rows.filter(isFocusableRow).map((row) => row.id),
      )
      expect(new Set(interactiveIds)).toEqual(new Set(SETTINGS_ACTIONS))
      expect(interactiveIds).toHaveLength(SETTINGS_ACTIONS.length)
      expect(auditSettingsTabs(tabs), locale).toEqual([])
    }
  })

  it("设置行映射表是穷举 Record 而非 Partial（漏项编译期拦截）", () => {
    const source = readFileSync(join(srcRoot, "tui/settings/tabs.ts"), "utf8")
    expect(source).toContain("Record<SettingsAction, SettingsRow>")
    expect(source).not.toContain("Partial<Record<SettingsAction")
  })

  it("槽位注册表声明齐全：名称唯一、挂载路径合法、入口统一走 registerTuiSlots", () => {
    const source = readFileSync(join(srcRoot, "tui/slots.tsx"), "utf8")
    const names = [...source.matchAll(/defineTuiSlot\(\{\s*\n\s*name:\s*"([^"]+)"/g)].map((m) => m[1])
    expect(new Set(names).size).toBe(names.length)
    expect(names).toEqual([
      "context-panel",
      "compaction-progress-panel",
      "migration-progress-panel",
      "grouped-progress-panel",
      "model-panel",
      "cache-panel",
      "summary-panel",
      "cache-drops-panel",
      "settings-command",
      "cache-drops-command",
    ])
    const appends = [...source.matchAll(/append:\s*"([^"]+)"/g)].map((m) => m[1])
    for (const append of appends) {
      expect(["sidebar.content", "app", "prompt.footer.status"]).toContain(append)
    }
    const prepends = [...source.matchAll(/prepend:\s*"([^"]+)"/g)].map((m) => m[1])
    for (const prepend of prepends) {
      expect(["sidebar.content"]).toContain(prepend)
    }
    const main = readFileSync(join(srcRoot, "tui/main.tsx"), "utf8")
    expect(main).toContain("registerTuiSlots(context, { settings, updateSettings, openDrops })")
  })
})

describe("内核派生一致性", () => {
  it("事件类型由特征派生且与分发 switch 逐项一致", () => {
    expect([...HANDLED_EVENT_TYPES]).toEqual([...(sessionEventsFeature.events ?? [])])
    expect([...deriveHandledEventTypes([sessionEventsFeature])]).toEqual([...HANDLED_EVENT_TYPES])
    const dispatch = readFileSync(join(srcRoot, "compression/events/dispatch.ts"), "utf8")
    const cases = [...dispatch.matchAll(/case\s+"([^"]+)":/g)].map((m) => m[1])
    expect(new Set(cases)).toEqual(new Set(HANDLED_EVENT_TYPES))
    expect(cases).toHaveLength(HANDLED_EVENT_TYPES.length)
  })

  it("工具可见性由特征派生：设置关停与子代理都隐藏受控工具", () => {
    const features: readonly Feature<typeof DEFAULT_SETTINGS>[] = [
      defineFeature({ name: "compress", tool: "compress", settingKey: "enableCompressTool" }),
      defineFeature({ name: "search-context", tool: "search_context", settingKey: "enableSearchContextTool" }),
      defineFeature({ name: "plain", tool: "plain-tool" }),
    ]
    // 每个受控工具的 settingKey 都必须是声明表里的布尔服务端字段。
    for (const feature of features) {
      if (feature.settingKey === undefined) continue
      const def = SETTINGS_SPEC[feature.settingKey as keyof typeof SETTINGS_SPEC]
      expect(def.kind, feature.settingKey).toBe("boolean")
      expect(def.server, feature.settingKey).toBe(true)
    }
    const kernel = createKernel(features)
    expect(kernel.hiddenTools(DEFAULT_SETTINGS, false)).toEqual([])
    expect(
      kernel.hiddenTools({ ...DEFAULT_SETTINGS, enableCompressTool: false }, false),
    ).toEqual(["compress"])
    expect(kernel.hiddenTools(DEFAULT_SETTINGS, true)).toEqual([
      "compress",
      "search_context",
      "plain-tool",
    ])
  })

  it("notifySettings 按注册顺序统一回调每个特征，抛错向上抛", async () => {
    const calls: string[] = []
    const kernel = createKernel([
      defineFeature<Record<string, unknown>>({
        name: "a",
        onSettingsChange: () => {
          calls.push("a")
        },
      }),
      defineFeature<Record<string, unknown>>({
        name: "b",
        onSettingsChange: () => {
          calls.push("b")
        },
      }),
    ])
    await kernel.notifySettings({})
    expect(calls).toEqual(["a", "b"])

    const failing = createKernel([
      defineFeature<Record<string, unknown>>({
        name: "boom",
        onSettingsChange: () => {
          throw new Error("boom")
        },
      }),
      defineFeature<Record<string, unknown>>({
        name: "after",
        onSettingsChange: () => {
          calls.push("after")
        },
      }),
    ])
    await expect(failing.notifySettings({})).rejects.toThrow("boom")
    expect(calls).not.toContain("after")
  })

  it("事件总线订阅/取消/错误隔离", async () => {
    const bus = new KernelEventBus()
    const seen: string[] = []
    const off = bus.subscribe("evt", (event) => {
      seen.push(`first:${event.type}`)
    })
    bus.subscribe("evt", () => {
      throw new Error("handler boom")
    })
    bus.subscribe("evt", () => {
      seen.push("third")
    })
    await bus.emit("evt", { any: 1 })
    expect(seen).toEqual(["first:evt", "third"])
    off()
    await bus.emit("evt", null)
    expect(seen).toEqual(["first:evt", "third", "third"])
    await bus.emit("unsubscribed-type", null)
  })

  it("defineFeature 拒绝空名并冻结事件数组副本", () => {
    expect(() => defineFeature({ name: "  " })).toThrow()
    const events = ["a"]
    const feature = defineFeature({ name: "f", events })
    events.push("b")
    expect(feature.events).toEqual(["a"])
    expect(Object.isFrozen(feature.events)).toBe(true)
  })
})

describe("源码图：无循环依赖与分层边界", () => {
  it("src/** 运行时导入图无环", () => {
    const graph = runtimeGraph()
    const state = new Map<string, 0 | 1 | 2>()
    const stack: string[] = []
    const cycles: string[] = []
    const visit = (node: string): void => {
      state.set(node, 1)
      stack.push(node)
      for (const dep of graph.get(node) ?? []) {
        const depState = state.get(dep) ?? 0
        if (depState === 1) {
          const start = stack.indexOf(dep)
          cycles.push([...stack.slice(start), dep].join(" -> "))
        } else if (depState === 0) {
          visit(dep)
        }
      }
      stack.pop()
      state.set(node, 2)
    }
    for (const node of graph.keys()) {
      if ((state.get(node) ?? 0) === 0) visit(node)
    }
    expect(cycles).toEqual([])
  })

  it("src/shared/** 只依赖 shared 内部与 node 内置（运行时裸导入仅 node:*）", () => {
    const files = collectSourceFiles(join(srcRoot, "shared"))
    const fileSet = new Set(collectSourceFiles(srcRoot))
    const violations: string[] = []
    for (const rel of files) {
      const source = stripTypeOnlyImports(readFileSync(join(srcRoot, rel), "utf8"))
      for (const specifier of moduleSpecifiers(source)) {
        if (specifier.startsWith(".")) {
          const resolved = resolveRelative(rel, specifier, fileSet)
          if (resolved !== undefined && !resolved.startsWith("shared/")) {
            violations.push(`${rel} -> ${specifier} (${resolved})`)
          } else if (resolved === undefined) {
            violations.push(`${rel} -> ${specifier} (unresolved)`)
          }
        } else if (!specifier.startsWith("node:")) {
          violations.push(`${rel} -> ${specifier} (bare)`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it("src/core/** 只依赖 core 内部相对模块", () => {
    const files = collectSourceFiles(join(srcRoot, "core"))
    const fileSet = new Set(collectSourceFiles(srcRoot))
    const violations: string[] = []
    for (const rel of files) {
      const source = stripTypeOnlyImports(readFileSync(join(srcRoot, rel), "utf8"))
      for (const specifier of moduleSpecifiers(source)) {
        if (!specifier.startsWith(".")) continue
        const resolved = resolveRelative(rel, specifier, fileSet)
        if (!resolved?.startsWith("core/")) {
          violations.push(`${rel} -> ${specifier}`)
        }
      }
    }
    expect(violations).toEqual([])
  })
})
