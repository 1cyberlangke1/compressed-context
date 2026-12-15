import { describe, expect, it } from "vitest"

import {
  applyScaleTokens,
  loadEffectiveScale,
  recordScaleFeedback,
  SCALE_FACTOR_MAX,
  SCALE_FACTOR_MIN,
  type ScaleState,
} from "../src/compression/estimate-scale.ts"
import type { StorageLike } from "../src/compression/state.ts"
import { estimateContext, totalCategories, type MessageLike } from "../src/shared/tokens.ts"

/** 内存 storage：键值对，行为与插件 ctx.storage 一致。 */
function memoryStorage(): StorageLike & { readonly values: Map<string, unknown> } {
  const values = new Map<string, unknown>()
  return {
    values,
    get: (key) => Promise.resolve(values.get(key) as never),
    set: (key, value) => {
      values.set(key, value)
      return Promise.resolve()
    },
    remove: (key) => {
      values.delete(key)
      return Promise.resolve()
    },
  }
}

/** 构造一段逐步增长的模拟对话，覆盖 system / tools / user / tool 结果。 */
function turnInput(turn: number): {
  readonly system: readonly { readonly type: string; readonly text: string }[]
  readonly tools: Readonly<Record<string, { readonly description: string; readonly input: unknown }>>
  readonly messages: readonly MessageLike[]
} {
  const system = [{ type: "text", text: `You are a coding agent. ${"Follow repository rules. ".repeat(60)}` }]
  const tools = {
    read: {
      description: `Read a file from disk. ${"Returns numbered lines. ".repeat(12)}`,
      input: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  }
  const messages: MessageLike[] = [
    { role: "user", content: [{ type: "text", text: "please inspect the module and fix the bug" }] },
  ]
  for (let index = 0; index <= turn; index += 1) {
    messages.push({
      role: "user",
      content: [
        {
          type: "text",
          text: `step ${index.toString()}: ${"implement parser and tests; inspect diffs. ".repeat(20 + index)}`,
        },
      ],
    })
    messages.push({
      role: "tool",
      content: [
        {
          type: "tool",
          name: "read",
          input: { path: `src/module-${index.toString()}.ts` },
          result: {
            content: [
              {
                type: "text",
                text: `export function f${index.toString()}(x: number) { return x + ${index.toString()} }\n${"// code line\n".repeat(30 + index)}`,
              },
            ],
          },
        },
      ],
    })
  }
  return { system, tools, messages }
}

describe("estimate-scale 真实使用模拟", () => {
  it("多轮上下文持续增长时，真实 usage 反馈学习后不允许低估", async () => {
    const storage = memoryStorage()
    const model = { providerID: "prov", id: "sim-growth-model" }
    const modelFactor = 1.37
    for (let turn = 0; turn < 25; turn += 1) {
      const input = turnInput(turn)
      const local = estimateContext(input)
      const baseTotal = totalCategories(local.categories)
      const real = Math.round(baseTotal * modelFactor)
      const effective = await loadEffectiveScale(storage, model)
      const estimate = applyScaleTokens(baseTotal, effective.factor)
      if (turn > 0) {
        // 首轮先学习；之后每条请求的估算都必须不低于真实 usage。
        expect(estimate).toBeGreaterThanOrEqual(real)
      }
      await recordScaleFeedback(storage, model, { baseTokens: baseTotal, realTokens: real })
      const after = await loadEffectiveScale(storage, model)
      expect(applyScaleTokens(baseTotal, after.factor)).toBeGreaterThanOrEqual(real)
    }
    const final = await loadEffectiveScale(storage, model)
    expect(final.factor).toBeGreaterThanOrEqual(SCALE_FACTOR_MIN)
    expect(final.factor).toBeLessThanOrEqual(SCALE_FACTOR_MAX)
    expect(final.factor).toBeCloseTo(modelFactor, 3)
  })

  it("学习后插入一次 4.55 倍脏 usage，不会抬高后续估算", async () => {
    const storage = memoryStorage()
    const model = { providerID: "prov", id: "sim-dirty-model" }
    const input = turnInput(2)
    const local = estimateContext(input)
    const baseTotal = totalCategories(local.categories)
    const real = Math.round(baseTotal * 1.25)
    await recordScaleFeedback(storage, model, { baseTokens: baseTotal, realTokens: real })
    const learned = (await loadEffectiveScale(storage, model)).factor
    await recordScaleFeedback(storage, model, { baseTokens: baseTotal, realTokens: Math.round(baseTotal * 4.55) })
    const afterDirty = await loadEffectiveScale(storage, model)
    expect(afterDirty.factor).toBe(learned)
    expect(applyScaleTokens(baseTotal, afterDirty.factor)).toBeGreaterThanOrEqual(real)
    expect(afterDirty.factor).toBeLessThan(1.4)
  })

  it("实际分词更省时安全观测缓慢回落，但每轮仍不低于真实 usage", async () => {
    const storage = memoryStorage()
    const model = { providerID: "prov", id: "sim-decay-model" }
    const input = turnInput(1)
    const local = estimateContext(input)
    const baseTotal = totalCategories(local.categories)
    await recordScaleFeedback(storage, model, { baseTokens: baseTotal, realTokens: Math.round(baseTotal * 1.6) })
    let lastFactor = (await loadEffectiveScale(storage, model)).factor
    for (let turn = 0; turn < 100; turn += 1) {
      const real = Math.round(baseTotal * 1.1)
      const effective = await loadEffectiveScale(storage, model)
      expect(applyScaleTokens(baseTotal, effective.factor)).toBeGreaterThanOrEqual(real)
      await recordScaleFeedback(storage, model, { baseTokens: baseTotal, realTokens: real })
      lastFactor = (await loadEffectiveScale(storage, model)).factor
    }
    expect(lastFactor).toBeGreaterThanOrEqual(1)
    expect(lastFactor).toBeLessThan(1.2)
  })

  it("小样本请求也会学习，下一轮不再低估", async () => {
    const storage = memoryStorage()
    const model = { providerID: "prov", id: "sim-small-model" }
    const messages: readonly MessageLike[] = [{ role: "user", content: [{ type: "text", text: "hi" }] }]
    const local = estimateContext({ system: [], tools: {}, messages })
    const baseTotal = totalCategories(local.categories)
    const real = Math.max(baseTotal + 1, Math.round(baseTotal * 1.5))
    await recordScaleFeedback(storage, model, { baseTokens: baseTotal, realTokens: real })
    const effective = await loadEffectiveScale(storage, model)
    expect(applyScaleTokens(baseTotal, effective.factor)).toBeGreaterThanOrEqual(real)
    expect((storage.values.get("estimate:scale:model:sim-small-model") as ScaleState | undefined)?.samples).toBe(1)
  })

  it("同一模型换供应商后共享全局层继续生效，学习后两边都不低估", async () => {
    const storage = memoryStorage()
    const a = { providerID: "prov-a", id: "sim-shared-model" }
    const b = { providerID: "prov-b", id: "sim-shared-model" }
    const input = turnInput(0)
    const local = estimateContext(input)
    const baseTotal = totalCategories(local.categories)
    await recordScaleFeedback(storage, a, { baseTokens: baseTotal, realTokens: Math.round(baseTotal * 1.2) })
    await recordScaleFeedback(storage, b, { baseTokens: baseTotal, realTokens: Math.round(baseTotal * 1.5) })
    const effective = await loadEffectiveScale(storage, a)
    expect(applyScaleTokens(baseTotal, effective.factor)).toBeGreaterThanOrEqual(Math.round(baseTotal * 1.5))
  })
})

