/**
 * 行级差异：把两段文本按行对齐，供并排对比视图渲染。
 *
 * 只做纯计算，不依赖终端库。对齐规则：
 * 1. 先吃掉公共前缀和公共后缀，中间段才做 Myers O((N+M)D) 最小编辑脚本。
 * 2. 中间段过大（或编辑距离过大）时按位置硬配对，避免撑爆内存。
 * 3. 一次连续的新增/删除块里按顺序配对，左右同行展示。
 */

/** 对齐后的一侧；行号从 1 开始。 */
export interface LineDiffLine {
  readonly no: number
  readonly text: string
}

/** 对齐后的一行；缺左侧或右侧表示该行只在一侧出现。 */
export interface LineDiffRow {
  readonly left?: LineDiffLine
  readonly right?: LineDiffLine
  readonly kind: "same" | "change"
}

/** 中间段 Myers 允许的最大 N×M；超过就按位置配对。 */
const MAX_MYERS_CELLS = 4_000_000

/**
 * Myers 前向搜索的编辑距离上限；超过就按位置配对。
 * 回溯轨迹按每层实际跨度切片保存，总量约 D²/2，上限把峰值内存压在约 8MB。
 */
const MAX_MYERS_D = 2_048

/** 输入：文本；输出：按行拆开的数组；保留空行，行尾 `\r` 去掉。 */
export function splitLines(text: string): readonly string[] {
  return text.split(/\r?\n/)
}

/**
 * 输入：两段文本。
 * 输出：按行对齐的差异行；相同行 kind=same，其余 kind=change。
 * 预期：相同行在左右两侧都有且行号各自递增；只在左侧出现的行 right 缺省，反之亦然。
 */
export function diffLines(leftText: string, rightText: string): readonly LineDiffRow[] {
  const left = splitLines(leftText)
  const right = splitLines(rightText)
  let start = 0
  const limit = Math.min(left.length, right.length)
  while (start < limit && left[start] === right[start]) start += 1
  let endLeft = left.length
  let endRight = right.length
  while (endLeft > start && endRight > start && left[endLeft - 1] === right[endRight - 1]) {
    endLeft -= 1
    endRight -= 1
  }

  const rows: LineDiffRow[] = []
  for (let index = 0; index < start; index += 1) {
    rows.push(sameRow(index + 1, index + 1, left[index] ?? ""))
  }
  rows.push(...diffMiddle(left.slice(start, endLeft), right.slice(start, endRight), start, start))
  const tail = left.length - endLeft
  for (let index = 0; index < tail; index += 1) {
    rows.push(sameRow(endLeft + index + 1, endRight + index + 1, left[endLeft + index] ?? ""))
  }
  return rows
}

/** 输入：两侧行 + 行号偏移；输出：中间段的差异行。 */
function diffMiddle(
  left: readonly string[],
  right: readonly string[],
  leftOffset: number,
  rightOffset: number,
): readonly LineDiffRow[] {
  if (left.length === 0) {
    return right.map((text, index) => changeRow(undefined, { no: rightOffset + index + 1, text }))
  }
  if (right.length === 0) {
    return left.map((text, index) => changeRow({ no: leftOffset + index + 1, text }, undefined))
  }
  if (left.length * right.length > MAX_MYERS_CELLS) return pairByIndex(left, right, leftOffset, rightOffset)
  const ops = myersOps(left, right)
  if (ops === undefined) return pairByIndex(left, right, leftOffset, rightOffset)
  return pairOps(ops, left, right, leftOffset, rightOffset)
}

/** LCS 回溯用的一步。 */
type Op =
  | { readonly kind: "same"; readonly left: number; readonly right: number }
  | { readonly kind: "left"; readonly left: number }
  | { readonly kind: "right"; readonly right: number }

/**
 * 输入：两侧行。
 * 输出：最小编辑脚本对应的相同/删除/新增操作序列；编辑距离超过上限时 undefined。
 * 预期：Myers O((N+M)D) 前向搜索逐层推进对角线并记录轨迹，回溯得到正序操作；
 *       平局时优先删除左侧行，再由 `pairOps` 把连续变更块按位置配对；
 *       输出格式与行配对规则不变，重复行间的锚点选择由最小编辑脚本决定。
 */
function myersOps(left: readonly string[], right: readonly string[]): readonly Op[] | undefined {
  const n = left.length
  const m = right.length
  const max = n + m
  const offset = max + 1
  const v = new Int32Array(2 * max + 3)
  // trace[d] 是第 d 层搜索开始前的 V 切片，覆盖对角线 k ∈ [-(d+1), d+1]，下标 = k + d + 1。
  const trace: Int32Array[] = []
  let foundD = -1
  for (let d = 0; d <= max; d += 1) {
    if (d > MAX_MYERS_D) return undefined
    trace.push(v.slice(offset - d - 1, offset + d + 2))
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0))) {
        x = v[offset + k + 1] ?? 0
      } else {
        x = (v[offset + k - 1] ?? 0) + 1
      }
      let y = x - k
      while (x < n && y < m && left[x] === right[y]) {
        x += 1
        y += 1
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        foundD = d
        break
      }
    }
    if (foundD >= 0) break
  }
  if (foundD < 0) return undefined

  const reversed: Op[] = []
  let x = n
  let y = m
  for (let d = foundD; d >= 1; d -= 1) {
    const vPrev = trace[d]
    if (vPrev === undefined) return undefined
    const base = d + 1
    const k = x - y
    const prevK =
      k === -d || (k !== d && (vPrev[k - 1 + base] ?? 0) < (vPrev[k + 1 + base] ?? 0)) ? k + 1 : k - 1
    const prevX = vPrev[prevK + base] ?? 0
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      reversed.push({ kind: "same", left: x - 1, right: y - 1 })
      x -= 1
      y -= 1
    }
    if (x === prevX) {
      reversed.push({ kind: "right", right: y - 1 })
      y -= 1
    } else {
      reversed.push({ kind: "left", left: x - 1 })
      x -= 1
    }
  }
  while (x > 0 && y > 0) {
    reversed.push({ kind: "same", left: x - 1, right: y - 1 })
    x -= 1
    y -= 1
  }
  reversed.reverse()
  return reversed
}

/** 输入：差异操作序列 + 两侧行 + 行号偏移；输出：左右配对后的行。 */
function pairOps(
  ops: readonly Op[],
  left: readonly string[],
  right: readonly string[],
  leftOffset: number,
  rightOffset: number,
): readonly LineDiffRow[] {
  const rows: LineDiffRow[] = []
  let pendingLeft: number[] = []
  let pendingRight: number[] = []

  /** 输入：无；输出：无；预期：把待配对的两侧行按顺序合成 change 行。 */
  const flush = (): void => {
    const count = Math.max(pendingLeft.length, pendingRight.length)
    for (let index = 0; index < count; index += 1) {
      const leftIndex = pendingLeft[index]
      const rightIndex = pendingRight[index]
      rows.push(
        changeRow(
          leftIndex === undefined ? undefined : { no: leftOffset + leftIndex + 1, text: left[leftIndex] ?? "" },
          rightIndex === undefined ? undefined : { no: rightOffset + rightIndex + 1, text: right[rightIndex] ?? "" },
        ),
      )
    }
    pendingLeft = []
    pendingRight = []
  }

  for (const op of ops) {
    if (op.kind === "same") {
      flush()
      rows.push(sameRow(leftOffset + op.left + 1, rightOffset + op.right + 1, left[op.left] ?? ""))
    } else if (op.kind === "left") {
      pendingLeft.push(op.left)
    } else {
      pendingRight.push(op.right)
    }
  }
  flush()
  return rows
}

/** 输入：两侧行 + 偏移；输出：按位置硬配对的行；用于超大中间段。 */
function pairByIndex(
  left: readonly string[],
  right: readonly string[],
  leftOffset: number,
  rightOffset: number,
): readonly LineDiffRow[] {
  const rows: LineDiffRow[] = []
  const count = Math.max(left.length, right.length)
  for (let index = 0; index < count; index += 1) {
    const leftText = left[index]
    const rightText = right[index]
    const leftLine = leftText === undefined ? undefined : { no: leftOffset + index + 1, text: leftText }
    const rightLine = rightText === undefined ? undefined : { no: rightOffset + index + 1, text: rightText }
    if (leftText !== undefined && leftText === rightText) {
      rows.push(sameRow(leftOffset + index + 1, rightOffset + index + 1, leftText))
      continue
    }
    rows.push(changeRow(leftLine, rightLine))
  }
  return rows
}

/** 输入：两侧行号 + 文本；输出：相同行。 */
function sameRow(leftNo: number, rightNo: number, text: string): LineDiffRow {
  return { left: { no: leftNo, text }, right: { no: rightNo, text }, kind: "same" }
}

/** 输入：两侧行（可缺）；输出：变化行。 */
function changeRow(left: LineDiffLine | undefined, right: LineDiffLine | undefined): LineDiffRow {
  return {
    ...(left === undefined ? {} : { left }),
    ...(right === undefined ? {} : { right }),
    kind: "change",
  }
}
