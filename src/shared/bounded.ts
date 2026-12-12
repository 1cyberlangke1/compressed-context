/**
 * 有界 LRU 容器工具。
 *
 * 输入：普通 Map / Set、键、容量上限。
 * 输出：原地增删，不创建新容器。
 * 预期：所有长期驻留进程的缓存共用同一套淘汰规则，避免每个模块各写一遍循环。
 */

/**
 * 输入：Map、键、值、容量上限。
 * 输出：无。
 * 预期：写入后刷新该键的 LRU 顺序；超过上限时按插入顺序淘汰最旧条目。
 */
export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (max <= 0) {
    map.delete(key)
    return
  }
  map.delete(key)
  map.set(key, value)
  trimBounded(map, max)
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
  while (map.size > Math.max(0, max)) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/**
 * 输入：Set、键、容量上限。
 * 输出：无。
 * 预期：写入后刷新该键的 LRU 顺序；超过上限时按插入顺序淘汰最旧条目。
 */
export function addBounded<K>(set: Set<K>, key: K, max: number): void {
  if (max <= 0) {
    set.delete(key)
    return
  }
  set.delete(key)
  set.add(key)
  while (set.size > max) {
    const oldest = set.keys().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}
