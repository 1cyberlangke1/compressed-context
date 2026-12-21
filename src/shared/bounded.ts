/**
 * 有界 LRU 容器工具。
 *
 * 输入：普通 Map / Set、键、容量上限。
 * 输出：原地增删，不创建新容器。
 * 预期：所有长期驻留进程的缓存共用同一套淘汰规则，避免每个模块各写一遍循环。
 */

function normalizeMax(max: number): number {
  if (!Number.isFinite(max) || max <= 0) return 0
  return Math.floor(max)
}

/**
 * 输入：Map、键、值、容量上限。
 * 输出：无。
 * 预期：写入后刷新该键的 LRU 顺序；超过上限时按插入顺序淘汰最旧条目。
 */
export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  const limit = normalizeMax(max)
  if (limit <= 0) {
    map.delete(key)
    trimBounded(map, 0)
    return
  }
  map.delete(key)
  map.set(key, value)
  trimBounded(map, limit)
}

/**
 * 输入：Map、键。
 * 输出：命中的值；未命中时 undefined。
 * 预期：命中后刷新 LRU 顺序，保证热点键不会被过早淘汰。
 */
export function getBounded<K, V>(map: Map<K, V>, key: K): V | undefined {
  const value = map.get(key)
  if (value === undefined) return undefined
  map.delete(key)
  map.set(key, value)
  return value
}

/**
 * 输入：Map、容量上限。
 * 输出：无。
 * 预期：只做淘汰，不改变命中顺序；供已经手动 set 过的调用方复用。
 */
export function trimBounded<K, V>(map: Map<K, V>, max: number): void {
  const limit = normalizeMax(max)
  while (map.size > limit) {
    const first = map.keys().next()
    if (first.done) break
    map.delete(first.value)
  }
}

/**
 * 输入：Set、键、容量上限。
 * 输出：无。
 * 预期：写入后刷新该键的 LRU 顺序；超过上限时按插入顺序淘汰最旧条目。
 */
export function addBounded<K>(set: Set<K>, key: K, max: number): void {
  const limit = normalizeMax(max)
  if (limit <= 0) {
    set.delete(key)
    while (set.size > 0) {
      const first = set.keys().next()
      if (first.done) break
      set.delete(first.value)
    }
    return
  }
  set.delete(key)
  set.add(key)
  while (set.size > limit) {
    const first = set.keys().next()
    if (first.done) break
    set.delete(first.value)
  }
}

/** 输入：WeakMap、键、惰性创建函数；输出：该键对应的唯一容器（不存在时创建并写回）。 */
export function weakMapEntry<K extends object, V>(
  map: WeakMap<K, V>,
  key: K,
  create: () => NoInfer<V>,
): V {
  let entry = map.get(key)
  if (entry === undefined) {
    entry = create()
    map.set(key, entry)
  }
  return entry
}
