import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// 测试隔离：全局配置、SQLite 数据库与语义模型缓存全部指向临时目录，避免污染本机真实环境。
const testRoot = mkdtempSync(join(tmpdir(), "cc-test-home-"))
process.once("exit", () => {
  try {
    rmSync(testRoot, { recursive: true, force: true })
  } catch {
    // 清理失败不影响测试结果
  }
})
process.env["OPENCODE_TEST_HOME"] = testRoot
process.env["XDG_DATA_HOME"] = join(testRoot, "xdg-data")
process.env["OPENCODE_COMPRESSED_CONTEXT_DB"] = join(testRoot, "transcripts.sqlite")
process.env["OPENCODE_COMPRESSED_CONTEXT_MODEL_DIR"] = join(testRoot, "models", "blink-multilingual-64M-int8")
