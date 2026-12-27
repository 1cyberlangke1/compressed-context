/** 插件做归属判断所需的最小 location 形状。 */
export interface LocationLike {
  readonly directory: string
  readonly workspaceID?: string | undefined
}

/**
 * 输入：原始目录路径。
 * 输出：归一化后的目录键。
 * 预期：统一 Windows 反斜杠与正斜杠、去除非根目录末尾斜杠、归一化 Windows 盘符大小写，
 *       避免 opencode.db 存 `C:/Users/...` 而运行上下文给 `C:\Users\...` 导致归属误判。
 */
export function normalizeLocationDirectory(directory: string): string {
  const slashed = directory.replace(/\\/g, "/")
  const normalizedDrive = /^[A-Z]:\//.test(slashed)
    ? `${slashed.slice(0, 1).toLowerCase()}${slashed.slice(1)}`
    : slashed
  if (/^\/+$/.test(normalizedDrive)) return "/"
  if (/^[a-z]:\/+$/.test(normalizedDrive)) return `${normalizedDrive.slice(0, 2)}/`
  return normalizedDrive.replace(/\/+$/, "")
}

/**
 * 输入：两个 location（可为 undefined）。
 * 输出：是否属于同一 location。
 * 预期：归一化后的 directory 与 workspaceID 都相等才为 true；任一侧缺失一律 false。
 *       宿主按 `Location.Ref = directory + workspaceID` 分配实例，只比目录会把
 *       同目录不同 workspace 的两个实例认成同一个，导致重复记账。
 */
export function sameLocation(
  left: LocationLike | undefined,
  right: LocationLike | undefined,
): boolean {
  if (left === undefined || right === undefined) return false
  return (
    normalizeLocationDirectory(left.directory) === normalizeLocationDirectory(right.directory) &&
    left.workspaceID === right.workspaceID
  )
}
