import { writeConfigValues, type ConfigWriteResult } from "./config-file.ts"

/** 写入结果；失败时 error 是可直接展示的原因。 */
export type NativeCompactionWriteResult = ConfigWriteResult

/**
 * 输入：要修改的配置文件路径。
 * 输出：成功或解析/写入错误。
 * 预期：复用 config-file.ts 的 jsonc-parser 保注释编辑与原子写；解析失败绝不写文件。
 *       放在服务端执行，TUI 插件不直接依赖 jsonc-parser。
 */
export async function disableNativeCompaction(path: string): Promise<NativeCompactionWriteResult> {
  return writeConfigValues(path, { compaction: { auto: false } })
}
