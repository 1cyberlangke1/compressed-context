/**
 * 从上游响应报文里提取 usage。
 *
 * 宿主对 `primary` 请求有精确的 `step.ended`；压缩、标题与 `generate` 请求没有
 * 统一的 usage 事件，只能从 `http.response` 的原始响应体里读。
 *
 * 这里不按厂商分支，而是通用地扫描 JSON 里的数值字段：
 * - 含 `cached` / `cache_read` / `cache_hit` → 命中缓存
 * - 含 `cache_creation` / `cache_write` → 写入缓存
 * - 含 `prompt` 或 `input_tokens` → 输入
 * - 含 `completion` / `output_tokens` / `candidates` / `thought` → 输出
 * 同一请求的多个分片按字段取最大值；输入再按「总输入 - 缓存读 - 缓存写」折算。
 * 解析不到就返回 undefined，绝不猜。
 */

import type { StepTokens } from "./cache.ts"

/** 跨分片累加的 usage 计数（原地维护，逐字段取最大值）。 */
interface UsageAcc {
  totalInput?: number
  plainInput?: number
  output: number
  read: number
  write: number
}

/**
 * usage 键名预过滤：`classifyInto` 能命中的归一化键（cached/cache*、prompt、input/output tokens、
 * completion、candidates、thought）的原始文本超集。整行/整文不含任一子串时不可能有可归类数值，
 * 直接跳过反序列化，省掉大响应体里绝大多数分片的解析与遍历。
 */
const USAGE_HINT = /(?:cach|prompt|completion|candidates|thought|input[^a-z0-9]*tokens|output[^a-z0-9]*tokens)/i

/** 输入：键名；输出：小写、去掉分隔符后的形式，便于通用匹配。 */
function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "")
}

/**
 * 输入：普通对象 + 可变累加器；输出：无（原地并入）。
 * 预期：与旧 `classify` + `mergeMax` 组合逐字段等价——同一对象同时有 `input_tokens` 与缓存字段时
 *       只贡献 `plainInput`，不贡献 `totalInput`；其余字段跨对象取最大值。
 */
function classifyInto(record: Record<string, unknown>, acc: UsageAcc): void {
  let totalInput: number | undefined
  let plainInput: number | undefined
  let baseOutput = 0
  let thoughtOutput = 0
  let read = 0
  let write = 0
  let hasCacheHint = false

  for (const key of Object.keys(record)) {
    const value = record[key]
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) continue
    const name = normalizeKey(key)
    if (name.includes("cached") || name.includes("cacheread") || name.includes("cachehit")) {
      read = Math.max(read, value)
      hasCacheHint = true
      continue
    }
    if (name.includes("cachemiss")) {
      plainInput = Math.max(plainInput ?? 0, value)
      hasCacheHint = true
      continue
    }
    if (name.includes("cachecreation") || name.includes("cachewrite")) {
      write = Math.max(write, value)
      hasCacheHint = true
      continue
    }
    if (name.includes("reasoning")) continue
    if (name.includes("prompt")) {
      totalInput = Math.max(totalInput ?? 0, value)
      continue
    }
    if (name === "inputtokens") {
      plainInput = Math.max(plainInput ?? 0, value)
      continue
    }
    if (name.includes("maxoutput") || name.includes("limit")) continue
    if (name.includes("thought")) {
      thoughtOutput = Math.max(thoughtOutput, value)
      continue
    }
    if (
      name.includes("completion") ||
      name.includes("outputtokens") ||
      name.includes("candidates")
    ) {
      baseOutput = Math.max(baseOutput, value)
    }
  }
  const output = baseOutput + thoughtOutput

  // 同一对象同时有 input_tokens 与缓存字段：input_tokens 是非缓存输入。
  if (plainInput !== undefined && hasCacheHint) {
    acc.plainInput = Math.max(acc.plainInput ?? 0, plainInput)
  } else {
    const input = totalInput ?? plainInput
    if (input !== undefined) acc.totalInput = Math.max(acc.totalInput ?? 0, input)
  }
  acc.output = Math.max(acc.output, output)
  acc.read = Math.max(acc.read, read)
  acc.write = Math.max(acc.write, write)
}

/**
 * 输入：JSON 根节点列表 + 可变累加器；输出：无（原地累加）。
 * 预期：显式栈迭代遍历（节点栈与深度栈并行），只对普通对象分类、数组只下钻；深度受限，避免恶意嵌套。
 */
function walkRoots(roots: readonly unknown[], acc: UsageAcc): void {
  const nodes: unknown[] = []
  const depths: number[] = []
  for (let index = roots.length - 1; index >= 0; index -= 1) {
    nodes.push(roots[index])
    depths.push(0)
  }
  while (nodes.length > 0) {
    const node = nodes.pop()
    const depth = depths.pop() ?? 0
    if (depth > 10 || node === null || typeof node !== "object") continue
    if (Array.isArray(node)) {
      for (let index = node.length - 1; index >= 0; index -= 1) {
        nodes.push(node[index])
        depths.push(depth + 1)
      }
      continue
    }
    const record = node as Record<string, unknown>
    classifyInto(record, acc)
    const keys = Object.keys(record)
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      nodes.push(record[keys[index] ?? ""])
      depths.push(depth + 1)
    }
  }
}

/** 输入：原始响应文本；输出：要遍历的 JSON 根节点列表。预期：兼容裸 JSON 与 SSE；无 usage 提示的子串整段跳过。 */
function rootsOf(text: string): readonly unknown[] {
  const trimmed = text.trim()
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    if (!USAGE_HINT.test(trimmed)) return []
    try {
      return [JSON.parse(trimmed)]
    } catch {
      // 顶层不是单个 JSON：继续按行扫描。
    }
  }
  const roots: unknown[] = []
  let start = 0
  while (start <= text.length) {
    const newline = text.indexOf("\n", start)
    const lineEnd = newline < 0 ? text.length : newline
    const rawLine = text.slice(start, lineEnd)
    start = newline < 0 ? text.length + 1 : newline + 1
    const withoutCr = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
    const candidate = withoutCr.startsWith("data:") ? withoutCr.slice(5).trim() : withoutCr.trim()
    if (!candidate.startsWith("{") && !candidate.startsWith("[")) continue
    if (!USAGE_HINT.test(candidate)) continue
    try {
      roots.push(JSON.parse(candidate))
    } catch {
      // 单个分片损坏不影响其它分片。
    }
  }
  return roots
}

/** 输入：原始响应文本；输出：这次请求的 usage；解析不到返回 undefined。 */
export function usageFromWireBody(text: string): StepTokens | undefined {
  const acc: UsageAcc = { output: 0, read: 0, write: 0 }
  walkRoots(rootsOf(text), acc)
  const fromTotal = Math.max(0, (acc.totalInput ?? 0) - acc.read - acc.write)
  const input = Math.max(fromTotal, acc.plainInput ?? 0)
  const total = input + acc.output + acc.read + acc.write
  if (total <= 0) return undefined
  return {
    input,
    output: acc.output,
    reasoning: 0,
    cache: { read: acc.read, write: acc.write },
  }
}
