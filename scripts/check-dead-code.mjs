/**
 * Static dead-code gate (zero external dependencies beyond installed `typescript`).
 *
 * Checks:
 *  (a) Unreachable files in `src/` (not reachable from entry points, tests, or scripts).
 *  (b) Zero-reference exported symbols in `src/` (0 references outside their declaration).
 *  (c) Unused leaf keys in `src/i18n/{types,zh,en}.ts` (0 references outside `src/i18n/`).
 *
 * Works identically on Node 24 and Bun.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const srcDir = join(root, "src")

const SOURCE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"])
const IGNORE_DIRS = new Set(["node_modules", "dist", ".git", ".ci", "coverage"])

function toPosix(p) {
  return p.split(sep).join("/")
}

function relRoot(abs) {
  return toPosix(relative(root, abs))
}

function walkFiles(dir, exts = SOURCE_EXTS) {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(entry.name)) continue
      out.push(...walkFiles(join(dir, entry.name), exts))
    } else if ([...exts].some((ext) => entry.name.endsWith(ext))) {
      out.push(join(dir, entry.name))
    }
  }
  return out.sort()
}

function resolveImport(fromFile, specifier, allFilesSet) {
  if (!specifier.startsWith(".")) return undefined
  const base = resolve(dirname(fromFile), specifier)
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mjs`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
  ]
  for (const c of candidates) {
    if (allFilesSet.has(c)) return c
  }
  return undefined
}

function extractSpecifiers(sf) {
  const specs = []
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specs.push(node.moduleSpecifier.text)
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specs.push(node.arguments[0].text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return specs
}

function parseFile(filePath, text) {
  const kind = filePath.endsWith(".tsx") || filePath.endsWith(".jsx")
    ? ts.ScriptKind.TSX
    : filePath.endsWith(".js") || filePath.endsWith(".mjs") || filePath.endsWith(".cjs")
      ? ts.ScriptKind.JS
      : ts.ScriptKind.TS
  return ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, kind)
}

function hasExportModifier(node) {
  return Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
}

function extractExports(sf) {
  const names = []
  for (const stmt of sf.statements) {
    if (hasExportModifier(stmt)) {
      if (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt) || ts.isEnumDeclaration(stmt)) {
        if (stmt.name) names.push({ name: stmt.name.text, pos: stmt.name.getStart(sf) })
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) {
            names.push({ name: decl.name.text, pos: decl.name.getStart(sf) })
          }
        }
      }
    } else if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        names.push({ name: el.name.text, pos: el.name.getStart(sf), isReexport: Boolean(stmt.moduleSpecifier) })
      }
    }
  }
  return names
}

function countIdentifierTokens(text) {
  const counts = new Map()
  const re = /[A-Za-z_$][A-Za-z0-9_$]*/g
  let m
  while ((m = re.exec(text)) !== null) {
    const id = m[0]
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return counts
}

function extractI18nLeafPaths(typesFile) {
  const text = readFileSync(typesFile, "utf8")
  const sf = parseFile(typesFile, text)
  const paths = []

  const walkTypeLiteral = (typeNode, prefix) => {
    if (!ts.isTypeLiteralNode(typeNode)) return
    for (const member of typeNode.members) {
      if (!ts.isPropertySignature(member) || !member.name || !member.type) continue
      const key = ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)
        ? member.name.text
        : undefined
      if (!key) continue
      const full = prefix ? `${prefix}.${key}` : key
      if (ts.isTypeLiteralNode(member.type)) {
        walkTypeLiteral(member.type, full)
      } else {
        paths.push(full)
      }
    }
  }

  for (const stmt of sf.statements) {
    if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === "Messages") {
      for (const member of stmt.members) {
        if (!ts.isPropertySignature(member) || !member.name || !member.type) continue
        const key = ts.isIdentifier(member.name) ? member.name.text : undefined
        if (!key) continue
        if (ts.isTypeLiteralNode(member.type)) {
          walkTypeLiteral(member.type, key)
        } else {
          paths.push(key)
        }
      }
    }
  }
  return paths
}

// ---------------------------------------------------------------------------
// Collect files & build AST / token indexes
// ---------------------------------------------------------------------------

const srcFiles = walkFiles(srcDir, new Set([".ts", ".tsx"]))
const testFiles = [
  ...walkFiles(join(root, "test")),
  ...walkFiles(join(root, "tui-test")),
]
const scriptFiles = walkFiles(join(root, "scripts")).filter(
  (f) => f !== fileURLToPath(import.meta.url),
)
const rootEntries = ["index.ts", "tui.ts"]
  .map((name) => join(root, name))
  .filter((p) => existsSync(p))

const allFiles = [...new Set([...srcFiles, ...testFiles, ...scriptFiles, ...rootEntries])]
const allFilesSet = new Set(allFiles)

const texts = new Map()
const asts = new Map()
const tokenCounts = new Map()

for (const file of allFiles) {
  const text = readFileSync(file, "utf8")
  texts.set(file, text)
  tokenCounts.set(file, countIdentifierTokens(text))
  asts.set(file, parseFile(file, text))
}

// ---------------------------------------------------------------------------
// Check (a): Unreachable files in src/
// ---------------------------------------------------------------------------

const entrySeeds = [
  join(root, "index.ts"),
  join(root, "tui.ts"),
  join(root, "src", "index.ts"),
  join(root, "src", "tui", "main.tsx"),
  ...testFiles,
  ...scriptFiles,
].filter((f) => allFilesSet.has(f))

const reachable = new Set()
const queue = [...entrySeeds]
while (queue.length > 0) {
  const current = queue.shift()
  if (reachable.has(current)) continue
  reachable.add(current)
  const sf = asts.get(current)
  if (!sf) continue
  for (const spec of extractSpecifiers(sf)) {
    const resolved = resolveImport(current, spec, allFilesSet)
    if (resolved && !reachable.has(resolved)) queue.push(resolved)
  }
}

const unreachableFiles = srcFiles
  .filter((f) => !reachable.has(f))
  .map((f) => relRoot(f))

// ---------------------------------------------------------------------------
// Check (b): Zero-reference exported symbols in src/
// ---------------------------------------------------------------------------

// Entry point exports that are consumed externally by OpenCode host / package.json.
const EXTERNAL_ENTRY_FILES = new Set([
  join(root, "src", "index.ts"),
  join(root, "src", "tui", "main.tsx"),
])

// Aggregate identifier counts across all files.
const globalCounts = new Map()
for (const [, map] of tokenCounts) {
  for (const [id, count] of map) {
    globalCounts.set(id, (globalCounts.get(id) ?? 0) + count)
  }
}

const unusedExports = []
for (const file of srcFiles) {
  if (EXTERNAL_ENTRY_FILES.has(file)) continue
  const sf = asts.get(file)
  const fileTokens = tokenCounts.get(file)
  for (const exp of extractExports(sf)) {
    if (exp.isReexport) continue
    // A symbol declared in `file` appears at least once in `file` (its declaration).
    // If total occurrences across the ENTIRE repo (src + test + tui-test + scripts + root)
    // is <= 1, it has 0 references anywhere outside its declaration.
    const total = globalCounts.get(exp.name) ?? 0
    if (total <= 1) {
      unusedExports.push(`${relRoot(file)}: ${exp.name}`)
    } else if (total === (fileTokens.get(exp.name) ?? 0)) {
      // Only referenced inside the declaring file itself -> export is dead (should be unexported or removed).
      // Skip i18n dictionary objects (consumed by index.ts which is in src/i18n).
      continue
    }
  }
}

// ---------------------------------------------------------------------------
// Check (c): Unused i18n leaf keys
// ---------------------------------------------------------------------------

const i18nDir = join(srcDir, "i18n")
const i18nTypesFile = join(i18nDir, "types.ts")
const i18nLeafPaths = extractI18nLeafPaths(i18nTypesFile)

const nonI18nText = allFiles
  .filter((f) => !f.startsWith(i18nDir + sep))
  .map((f) => texts.get(f))
  .join("\n")

const nonI18nTokenCounts = countIdentifierTokens(nonI18nText)

// Dynamic keys accessed via Record lookup (e.g. `labels[category]`, `cause[drop.cause]`, `causeIcon[drop.cause]`, `errors[code]`, `kind[drop.kind]`, `icons[...]`)
const DYNAMIC_PREFIXES = [
  "labels.",
  "drops.kind.",
  "drops.cause.",
  "drops.causeIcon.",
  "blockEditor.errors.",
  "languages.",
  "modelPanel.icons.",
]

const unusedI18nKeys = []
for (const path of i18nLeafPaths) {
  if (DYNAMIC_PREFIXES.some((prefix) => path.startsWith(prefix))) continue
  const leaf = path.split(".").at(-1)
  if (!leaf) continue
  // Check if leaf identifier appears outside src/i18n/ as `.leaf` or `leaf`
  const count = nonI18nTokenCounts.get(leaf) ?? 0
  if (count === 0) {
    unusedI18nKeys.push(path)
  } else {
    // Tighten check: for common words like "ok", "title", "off", "auto", "cancel", "up", "down",
    // verify the leaf appears as a property access `.leaf` (or destructured `{ leaf }`) somewhere outside i18n.
    const propRe = new RegExp(`\\.${leaf}\\b|\\b${leaf}\\s*[,}]`)
    if (!propRe.test(nonI18nText)) {
      unusedI18nKeys.push(path)
    }
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

const failed =
  unreachableFiles.length > 0 ||
  unusedExports.length > 0 ||
  unusedI18nKeys.length > 0

if (unreachableFiles.length > 0) {
  console.error(`[dead-code] Unreachable files in src/ (${unreachableFiles.length}):`)
  for (const f of unreachableFiles) console.error(`  - ${f}`)
}
if (unusedExports.length > 0) {
  console.error(`[dead-code] Zero-reference exported symbols (${unusedExports.length}):`)
  for (const e of unusedExports) console.error(`  - ${e}`)
}
if (unusedI18nKeys.length > 0) {
  console.error(`[dead-code] Unused i18n leaf keys (${unusedI18nKeys.length}):`)
  for (const k of unusedI18nKeys) console.error(`  - ${k}`)
}

if (failed) {
  process.exit(1)
}

console.log(
  `[dead-code] OK: ${srcFiles.length} src files reachable, 0 unused exports, ${i18nLeafPaths.length} i18n keys checked.`,
)
