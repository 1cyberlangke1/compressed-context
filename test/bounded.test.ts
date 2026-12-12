import { describe, expect, it } from "vitest"

import { addBounded, getBounded, setBounded, trimBounded } from "../src/shared/bounded.ts"

describe("setBounded", () => {
  it("超过上限时淘汰最旧条目", () => {
    const map = new Map<string, number>()
    setBounded(map, "a", 1, 2)
    setBounded(map, "b", 2, 2)
    setBounded(map, "c", 3, 2)

    expect([...map.keys()]).toEqual(["b", "c"])
  })

  it("重复写入刷新 LRU 顺序", () => {
    const map = new Map<string, number>()
    setBounded(map, "a", 1, 2)
    setBounded(map, "b", 2, 2)
    setBounded(map, "a", 10, 2)
    setBounded(map, "c", 3, 2)

    expect([...map.keys()]).toEqual(["a", "c"])
    expect(map.get("a")).toBe(10)
  })

  it("上限为 0 时删除该键而不是保留", () => {
    const map = new Map<string, number>([["a", 1]])
    setBounded(map, "a", 2, 0)
    expect(map.size).toBe(0)
  })
})

describe("getBounded", () => {
  it("命中后刷新 LRU 顺序", () => {
    const map = new Map<string, number>()
    setBounded(map, "a", 1, 2)
    setBounded(map, "b", 2, 2)
    expect(getBounded(map, "a")).toBe(1)
    setBounded(map, "c", 3, 2)

    expect([...map.keys()]).toEqual(["a", "c"])
  })

  it("未命中返回 undefined 且不改变容器", () => {
    const map = new Map<string, number>([["a", 1]])
    expect(getBounded(map, "missing")).toBeUndefined()
    expect([...map.keys()]).toEqual(["a"])
  })
})

describe("trimBounded", () => {
  it("只保留最新的 N 个条目", () => {
    const map = new Map<string, number>([
      ["a", 1],
      ["b", 2],
      ["c", 3],
    ])
    trimBounded(map, 2)
    expect([...map.keys()]).toEqual(["b", "c"])
  })

  it("上限为 0 时清空", () => {
    const map = new Map<string, number>([["a", 1]])
    trimBounded(map, 0)
    expect(map.size).toBe(0)
  })
})

describe("addBounded", () => {
  it("超过上限时淘汰最旧条目", () => {
    const set = new Set<string>()
    addBounded(set, "a", 2)
    addBounded(set, "b", 2)
    addBounded(set, "c", 2)

    expect([...set]).toEqual(["b", "c"])
  })

  it("重复添加刷新 LRU 顺序", () => {
    const set = new Set<string>()
    addBounded(set, "a", 2)
    addBounded(set, "b", 2)
    addBounded(set, "a", 2)
    addBounded(set, "c", 2)

    expect([...set]).toEqual(["a", "c"])
  })
})
