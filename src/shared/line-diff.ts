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
  appendDiffMiddle(rows, left, start, endLeft, right, start, endRight)
  const tail = left.length - endLeft
  for (let index = 0; index < tail; index += 1) {
    rows.push(sameRow(endLeft + index + 1, endRight + index + 1, left[endLeft + index] ?? ""))
  }
  return rows
}

const OP_SAME = 0
const OP_LEFT = 1
const OP_RIGHT = 2

/** 输入：两侧原数组与中间段区间；输出：无（原地追加中间段差异行）。 */
function appendDiffMiddle(
  rows: LineDiffRow[],
  left: readonly string[],
  leftStart: number,
  leftEnd: number,
  right: readonly string[],
  rightStart: number,
  rightEnd: number,
): void {
  const n = leftEnd - leftStart
  const m = rightEnd - rightStart
  if (n === 0) {
    for (let i = 0; i < m; i += 1) {
      rows.push(changeRow(undefined, { no: rightStart + i + 1, text: right[rightStart + i] ?? "" }))
    }
    return
  }
  if (m === 0) {
    for (let i = 0; i < n; i += 1) {
      rows.push(changeRow({ no: leftStart + i + 1, text: left[leftStart + i] ?? "" }, undefined))
    }
    return
  }
  if (n * m > MAX_MYERS_CELLS) {
    appendPairByIndex(rows, left, leftStart, n, right, rightStart, m)
    return
  }
  const ops = myersOps(left, leftStart, n, right, rightStart, m)
  if (ops === undefined) {
    appendPairByIndex(rows, left, leftStart, n, right, rightStart, m)
    return
  }
  appendPairOps(rows, ops, left, leftStart, right, rightStart)
}

/**
 * 输入：两侧原数组及中间段起止。
 * 输出：逆序存储的紧凑操作码（`OP_SAME`/`OP_LEFT`/`OP_RIGHT`）；超编辑距离上限时 undefined。
 * 预期：行文本先 intern 为 32 位整数 ID，snake 内循环仅比较 Int32Array；
 *       回溯轨迹使用单一连续 Int32Array slab（按需倍增），避免每层 d 分配切片。
 */
function myersOps(
  left: readonly string[],
  leftStart: number,
  n: number,
  right: readonly string[],
  rightStart: number,
  m: number,
): { readonly buf: Uint8Array; readonly len: number } | undefined {
  const ids = new Map<string, number>()
  let nextId = 1
  const leftIds = new Int32Array(n)
  for (let i = 0; i < n; i += 1) {
    const line = left[leftStart + i] ?? ""
    let id = ids.get(line)
    if (id === undefined) {
      id = nextId
      nextId += 1
      ids.set(line, id)
    }
    leftIds[i] = id
  }
  const rightIds = new Int32Array(m)
  for (let i = 0; i < m; i += 1) {
    const line = right[rightStart + i] ?? ""
    let id = ids.get(line)
    if (id === undefined) {
      id = nextId
      nextId += 1
      ids.set(line, id)
    }
    rightIds[i] = id
  }

  const max = n + m
  const offset = max + 1
  const v = new Int32Array(2 * max + 3)
  // 扁平轨迹缓冲：traceStarts[d] 是第 d 层切片在 traceBuf 中的起始下标，长度 = 2*d + 3。
  const maxD = Math.min(max, MAX_MYERS_D)
  const traceStarts = new Int32Array(maxD + 1)
  let traceBuf = new Int32Array(Math.min(4096, (maxD + 2) * (maxD + 2)))
  let writePos = 0
  let foundD = -1

  for (let d = 0; d <= max; d += 1) {
    if (d > MAX_MYERS_D) return undefined
    const sliceLen = 2 * d + 3
    if (writePos + sliceLen > traceBuf.length) {
      let nextCap = traceBuf.length * 2
      while (nextCap < writePos + sliceLen) nextCap *= 2
      const grown = new Int32Array(nextCap)
      grown.set(traceBuf.subarray(0, writePos))
      traceBuf = grown
    }
    traceStarts[d] = writePos
    traceBuf.set(v.subarray(offset - d - 1, offset + d + 2), writePos)
    writePos += sliceLen

    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0))) {
        x = v[offset + k + 1] ?? 0
      } else {
        x = (v[offset + k - 1] ?? 0) + 1
      }
      let y = x - k
      while (x < n && y < m && leftIds[x] === rightIds[y]) {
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

  const buf = new Uint8Array(max)
  let len = 0
  let x = n
  let y = m
  for (let d = foundD; d >= 1; d -= 1) {
    const startIdx = traceStarts[d] ?? 0
    const base = startIdx + d + 1
    const k = x - y
    const prevK =
      k === -d || (k !== d && (traceBuf[base + k - 1] ?? 0) < (traceBuf[base + k + 1] ?? 0)) ? k + 1 : k - 1
    const prevX = traceBuf[base + prevK] ?? 0
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      buf[len] = OP_SAME
      len += 1
      x -= 1
      y -= 1
    }
    if (x === prevX) {
      buf[len] = OP_RIGHT
      len += 1
      y -= 1
    } else {
      buf[len] = OP_LEFT
      len += 1
      x -= 1
    }
  }
  while (x > 0 && y > 0) {
    buf[len] = OP_SAME
    len += 1
    x -= 1
    y -= 1
  }
  return { buf, len }
}

/** 输入：目标行数组 + 逆序紧凑操作码 + 两侧原数组与偏移；输出：无（原地追加配对行）。 */
function appendPairOps(
  rows: LineDiffRow[],
  ops: { readonly buf: Uint8Array; readonly len: number },
  left: readonly string[],
  leftOffset: number,
  right: readonly string[],
  rightOffset: number,
): void {
  const { buf, len } = ops
  let li = 0
  let ri = 0
  let pendingLeftStart = 0
  let pendingLeftCount = 0
  let pendingRightStart = 0
  let pendingRightCount = 0

  const flush = (): void => {
    const count = pendingLeftCount > pendingRightCount ? pendingLeftCount : pendingRightCount
    for (let index = 0; index < count; index += 1) {
      const hasLeft = index < pendingLeftCount
      const hasRight = index < pendingRightCount
      const lIdx = leftOffset + pendingLeftStart + index
      const rIdx = rightOffset + pendingRightStart + index
      rows.push(
        changeRow(
          hasLeft ? { no: lIdx + 1, text: left[lIdx] ?? "" } : undefined,
          hasRight ? { no: rIdx + 1, text: right[rIdx] ?? "" } : undefined,
        ),
      )
    }
    pendingLeftCount = 0
    pendingRightCount = 0
  }

  for (let p = len - 1; p >= 0; p -= 1) {
    const op = buf[p]
    if (op === OP_SAME) {
      if (pendingLeftCount > 0 || pendingRightCount > 0) flush()
      rows.push(sameRow(leftOffset + li + 1, rightOffset + ri + 1, left[leftOffset + li] ?? ""))
      li += 1
      ri += 1
    } else if (op === OP_LEFT) {
      if (pendingLeftCount === 0) pendingLeftStart = li
      pendingLeftCount += 1
      li += 1
    } else {
      if (pendingRightCount === 0) pendingRightStart = ri
      pendingRightCount += 1
      ri += 1
    }
  }
  if (pendingLeftCount > 0 || pendingRightCount > 0) flush()
}

/** 输入：目标行数组 + 两侧原数组与区间；输出：无（按位置硬配对；用于超大中间段）。 */
function appendPairByIndex(
  rows: LineDiffRow[],
  left: readonly string[],
  leftOffset: number,
  n: number,
  right: readonly string[],
  rightOffset: number,
  m: number,
): void {
  const count = n > m ? n : m
  for (let index = 0; index < count; index += 1) {
    const leftText = index < n ? left[leftOffset + index] : undefined
    const rightText = index < m ? right[rightOffset + index] : undefined
    const leftLine = leftText === undefined ? undefined : { no: leftOffset + index + 1, text: leftText }
    const rightLine = rightText === undefined ? undefined : { no: rightOffset + index + 1, text: rightText }
    if (leftText !== undefined && leftText === rightText) {
      rows.push(sameRow(leftOffset + index + 1, rightOffset + index + 1, leftText))
      continue
    }
    rows.push(changeRow(leftLine, rightLine))
  }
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
