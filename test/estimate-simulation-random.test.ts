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

/** 确定性 PRNG：同一 seed 每次运行得到同一组随机场景，失败可复现。 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

/** 输入：随机源；输出：随机文本片段。预期：混合英文、中文、代码、JSON、数字与标点。 */
function randomSnippet(rng: () => number): string {
  const pieces = [
    "Implement the parser and run unit tests. ",
    "请检查上下文中文与英文混合的情况。",
    "export function solve(input: number): number { return input * 2 }\n",
    '{"ok":true,"items":[{"id":1,"path":"src/index.ts"}],"errors":[]}',
    "1234567890 !@#$%^&*() {} [] <> /\\\\ | : ; ' \"",
    "The quick brown fox jumps over the lazy dog. ".repeat(3),
    "fn main() { println!(\"hello\"); }",
    "emoji 🙂🚀 and cyrillic пример текста",
  ]
  const count = 1 + Math.floor(rng() * 4)
  let text = ""
  for (let index = 0; index < count; index += 1) {
    text += pieces[Math.floor(rng() * pieces.length)] ?? ""
  }
  return text
}

/** 构造一轮随机上下文：随机 system/tools/消息数量与内容，模拟真实增长。 */
function randomContext(rng: () => number, turn: number): {
  readonly system: readonly { readonly type: string; readonly text: string }[]
  readonly tools: Readonly<Record<string, { readonly description: string; readonly input: unknown }>>
  readonly messages: readonly MessageLike[]
} {
  const systemText = `${randomSnippet(rng)}\n${randomSnippet(rng)}\n${"Rules. ".repeat(10 + Math.floor(rng() * 80))}`
  const toolCount = 1 + Math.floor(rng() * 3)
  const tools: Record<string, { readonly description: string; readonly input: unknown }> = {}
  for (let index = 0; index < toolCount; index += 1) {
    tools[`tool_${index.toString()}`] = {
      description: randomSnippet(rng),
      input: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    }
  }
  const messages: MessageLike[] = []
  const baseTurns = 2 + Math.floor(rng() * 3)
  for (let index = 0; index < baseTurns + turn; index += 1) {
    if (rng() < 0.5) {
      messages.push({ role: "user", content: [{ type: "text", text: randomSnippet(rng) }] })
    } else {
      messages.push({
        role: "tool",
        content: [
          {
            type: "tool",
            name: `tool_${Math.floor(rng() * toolCount).toString()}`,
            input: { path: `src/file-${index.toString()}.ts` },
            result: { content: [{ type: "text", text: randomSnippet(rng) }] },
          },
        ],
      })
    }
  }
  return { system: [{ type: "text", text: systemText }], tools, messages }
}

describe("estimate-scale 随机真实学习模拟", () => {
  it("随机模型倍率、随机上下文与随机脏观测下，学习后绝不低估且倍率有界", async () => {
    const SEEDS = [
      0x1a2b3c4d, 0x2b3c4d5e, 0x3c4d5e6f, 0x4d5e6f70, 0x5e6f7081, 0x6f708192,
      0x708192a3, 0x8192a3b4, 0x92a3b4c5, 0xa3b4c5d6,
    ]
    for (const seed of SEEDS) {
      const rng = mulberry32(seed)
      const storage = memoryStorage()
      const model = { providerID: `prov-${seed.toString(16)}`, id: `random-model-${seed.toString(16)}` }
      // 0.5x（实际更省 token）到 2.5x（实际更费 token），全部在可接受学习范围内。
      const modelFactor = 0.5 + rng() * 2.0
      let learned = false
      for (let turn = 0; turn < 18; turn += 1) {
        const input = randomContext(rng, turn)
        const local = estimateContext(input)
        const baseTotal = totalCategories(local.categories)
        if (baseTotal <= 0) continue
        const actual = Math.round(baseTotal * modelFactor)
        const effective = await loadEffectiveScale(storage, model)
        const estimate = applyScaleTokens(baseTotal, effective.factor)
        if (learned) {
          // 收到真实反馈后，任何后续请求都不允许估算低于真实 usage。
          expect(estimate, `seed=${seed.toString(16)} turn=${turn.toString()}`).toBeGreaterThanOrEqual(
            actual,
          )
        }

        const dirty = rng() < 0.2
        if (dirty && learned) {
          const before = storage.values.get(`estimate:scale:model:${model.id}`)
          const dirtyReal = Math.round(baseTotal * (3.2 + rng() * 5))
          await recordScaleFeedback(storage, model, { baseTokens: baseTotal, realTokens: dirtyReal })
          const after = storage.values.get(`estimate:scale:model:${model.id}`)
          expect(after, `seed=${seed.toString(16)} dirty should not change state`).toEqual(before)
          continue
        }

        await recordScaleFeedback(storage, model, { baseTokens: baseTotal, realTokens: actual })
        learned = true
        const after = await loadEffectiveScale(storage, model)
        expect(after.factor, `seed=${seed.toString(16)} factor lower bound`).toBeGreaterThanOrEqual(
          SCALE_FACTOR_MIN,
        )
        expect(after.factor, `seed=${seed.toString(16)} factor upper bound`).toBeLessThanOrEqual(
          SCALE_FACTOR_MAX,
        )
        expect(applyScaleTokens(baseTotal, after.factor)).toBeGreaterThanOrEqual(actual)
      }
      const final = await loadEffectiveScale(storage, model)
      expect(final.factor).toBeGreaterThanOrEqual(1)
      expect(final.factor).toBeLessThanOrEqual(SCALE_FACTOR_MAX)
      expect(storage.values.get(`estimate:scale:model:${model.id}`)).toMatchObject({ version: 1 })
    }
  })

  it("随机上下文中穿插脏观测不会污染学习曲线", async () => {
    const storage = memoryStorage()
    const model = { providerID: "prov-random", id: "random-dirty-model" }
    const rng = mulberry32(0xdeadbeef)
    const modelFactor = 1.8
    const input = randomContext(rng, 1)
    const local = estimateContext(input)
    const baseTotal = totalCategories(local.categories)
    await recordScaleFeedback(storage, model, {
      baseTokens: baseTotal,
      realTokens: Math.round(baseTotal * modelFactor),
    })
    const learned = storage.values.get(`estimate:scale:model:${model.id}`) as ScaleState
    for (let index = 0; index < 20; index += 1) {
      const dirtyRatio = 3.1 + rng() * 10
      await recordScaleFeedback(storage, model, {
        baseTokens: baseTotal,
        realTokens: Math.round(baseTotal * dirtyRatio),
      })
    }
    const after = storage.values.get(`estimate:scale:model:${model.id}`) as ScaleState
    expect(after.factor).toBe(learned.factor)
    expect(after.samples).toBe(learned.samples)
  })
})
