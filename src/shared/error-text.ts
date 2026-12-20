/** 输入：任意抛出的值；输出：人话错误文本。预期：RpcError 普通对象也能读出 type + message。 */
export function errorText(error: unknown): string {
  if (typeof error === "string") return error
  if (error instanceof Error) return error.message
  if (typeof error !== "object" || error === null) return Object.prototype.toString.call(error)
  const record = error as Record<string, unknown>
  const message = typeof record["message"] === "string" ? record["message"] : undefined
  const type = typeof record["type"] === "string" ? record["type"] : undefined
  if (message !== undefined && type !== undefined) return `${type}: ${message}`
  if (message !== undefined) return message
  return JSON.stringify(error)
}

/** 输入：任意异常；输出：可读的错误描述字符串。 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 输入：任意异常；输出：包含可选 `code` 的大写文本，便于 SQLite 错误分类匹配。 */
export function sqliteErrorText(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    return `${typeof code === "string" ? code : ""} ${error.message}`.toUpperCase()
  }
  return String(error).toUpperCase()
}
