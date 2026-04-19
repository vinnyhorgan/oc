import * as fs from "node:fs"
import * as path from "node:path"
import * as crypto from "node:crypto"
import type { Plugin } from "@opencode-ai/plugin"
import { tool } from "@opencode-ai/plugin"

// ── Token Estimation ────────────────────────────────────────────────────────────

function countTokens(content: string): number {
  return Math.ceil(content.length / 3.5)
}

function formatSavings(original: number, compressed: number): string {
  if (original === 0) return ""
  const saved = original - compressed
  const pct = Math.round((saved / original) * 100)
  if (pct === 0) return `  full: ${original} tok`
  return `  ${original} → ${compressed} tok  -${pct}%`
}

// ── Signature Extraction ────────────────────────────────────────────────────────

interface Signature {
  kind: string
  name: string
  params: string
  returnType: string
  isExported: boolean
  indent: number
}

function extractSignatures(content: string, ext: string): Signature[] {
  const lines = content.split("\n")
  const sigs: Signature[] = []

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const indent = line.length - line.trimStart().length

    let sig: Signature | null = null

    if (ext === "rs") {
      sig = matchRustFn(trimmed, indent)
        ?? matchRustStruct(trimmed, indent)
        ?? matchRustEnum(trimmed, indent)
        ?? matchRustTrait(trimmed, indent)
        ?? matchRustImpl(trimmed, indent)
    } else if (ext === "ts" || ext === "tsx" || ext === "js" || ext === "jsx") {
      sig = matchTsFn(trimmed, indent)
        ?? matchTsClass(trimmed, indent)
        ?? matchTsInterface(trimmed, indent)
        ?? matchTsType(trimmed, indent)
    } else if (ext === "py") {
      sig = matchPyFn(trimmed, indent) ?? matchPyClass(trimmed, indent)
    } else if (ext === "go") {
      sig = matchGoFn(trimmed, indent)
    } else if (ext === "c" || ext === "h") {
      sig = matchCFn(trimmed, indent)
        ?? matchCStruct(trimmed, indent)
        ?? matchCEnum(trimmed, indent)
        ?? matchCTypedef(trimmed, indent)
        ?? matchCMacro(trimmed, indent)
    }

    if (!sig) sig = matchGeneric(trimmed, indent)
    if (sig) sigs.push(sig)
  }

  return sigs
}

function matchRustFn(line: string, indent: number): Signature | null {
  const m = line.match(/^(?:pub\s+)?(?:async\s+)?fn\s+(\w+)\s*(?:<[^>]*>)?\s*\(([^)]*)\)(?:\s*->\s*([^@{]+))?/)
  if (!m) return null
  return { kind: "fn", name: m[1]!, params: m[2] ?? "", returnType: (m[3] ?? "").trim(), isExported: line.startsWith("pub "), indent }
}

function matchRustStruct(line: string, indent: number): Signature | null {
  const m = line.match(/^(?:pub\s+)?struct\s+(\w+)/)
  if (!m) return null
  return { kind: "struct", name: m[1]!, params: "", returnType: "", isExported: line.startsWith("pub "), indent }
}

function matchRustEnum(line: string, indent: number): Signature | null {
  const m = line.match(/^(?:pub\s+)?enum\s+(\w+)/)
  if (!m) return null
  return { kind: "enum", name: m[1]!, params: "", returnType: "", isExported: line.startsWith("pub "), indent }
}

function matchRustTrait(line: string, indent: number): Signature | null {
  const m = line.match(/^(?:pub\s+)?trait\s+(\w+)/)
  if (!m) return null
  return { kind: "trait", name: m[1]!, params: "", returnType: "", isExported: line.startsWith("pub "), indent }
}

function matchRustImpl(line: string, indent: number): Signature | null {
  const m = line.match(/^impl\s+(?:(\w+)\s+for\s+)?(\w+)/)
  if (!m) return null
  const name = m[1] ? `${m[1]} for ${m[2]}` : m[2]!
  return { kind: "impl", name, params: "", returnType: "", isExported: false, indent }
}

function matchTsFn(line: string, indent: number): Signature | null {
  const m = line.match(/^(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*(?:<[^>]*>)?\s*\(([^)]*)\)(?:\s*:\s*([^@{]+))?/)
  if (!m) return null
  return { kind: "fn", name: m[1]!, params: m[2] ?? "", returnType: (m[3] ?? "").trim(), isExported: line.startsWith("export "), indent }
}

function matchTsClass(line: string, indent: number): Signature | null {
  const m = line.match(/^(?:export\s+)?(?:abstract\s+)?class\s+(\w+)/)
  if (!m) return null
  return { kind: "class", name: m[1]!, params: "", returnType: "", isExported: line.startsWith("export "), indent }
}

function matchTsInterface(line: string, indent: number): Signature | null {
  const m = line.match(/^(?:export\s+)?interface\s+(\w+)/)
  if (!m) return null
  return { kind: "interface", name: m[1]!, params: "", returnType: "", isExported: line.startsWith("export "), indent }
}

function matchTsType(line: string, indent: number): Signature | null {
  const m = line.match(/^(?:export\s+)?type\s+(\w+)/)
  if (!m) return null
  return { kind: "type", name: m[1]!, params: "", returnType: "", isExported: line.startsWith("export "), indent }
}

function matchPyFn(line: string, indent: number): Signature | null {
  const m = line.match(/^def\s+(\w+)\s*\(([^)]*)\)/)
  if (!m) return null
  return { kind: "fn", name: m[1]!, params: m[2] ?? "", returnType: "", isExported: false, indent }
}

function matchPyClass(line: string, indent: number): Signature | null {
  const m = line.match(/^class\s+(\w+)/)
  if (!m) return null
  return { kind: "class", name: m[1]!, params: "", returnType: "", isExported: false, indent }
}

function matchGoFn(line: string, indent: number): Signature | null {
  const m = line.match(/^func\s+(?:\([^)]+\)\s+)?(\w+)\s*\(([^)]*)\)(?:\s*\(.*?\))?/)
  if (!m) return null
  return { kind: "fn", name: m[1]!, params: m[2] ?? "", returnType: "", isExported: false, indent }
}

function matchCFn(line: string, indent: number): Signature | null {
  const m = line.match(/^(?:static\s+)?(?:inline\s+)?(?:\w+\s+)+\*?\s*(\w+)\s*\(([^)]*)\)\s*[{;]?/)
  if (!m) return null
  if (["if", "while", "for", "switch", "return", "sizeof", "case"].includes(m[1]!)) return null
  return { kind: "fn", name: m[1]!, params: m[2] ?? "", returnType: "", isExported: !line.startsWith("static "), indent }
}

function matchCStruct(line: string, indent: number): Signature | null {
  const m = line.match(/^(?:typedef\s+)?struct\s+(\w*)\s*{?/)
  if (!m) return null
  const name = m[1] || "<anonymous>"
  return { kind: "struct", name, params: "", returnType: "", isExported: true, indent }
}

function matchCEnum(line: string, indent: number): Signature | null {
  const m = line.match(/^(?:typedef\s+)?enum\s+(\w*)\s*{?/)
  if (!m) return null
  const name = m[1] || "<anonymous>"
  return { kind: "enum", name, params: "", returnType: "", isExported: true, indent }
}

function matchCTypedef(line: string, indent: number): Signature | null {
  const m = line.match(/^typedef\s+.*\s+(\w+)\s*;/)
  if (!m) return null
  return { kind: "typedef", name: m[1]!, params: "", returnType: "", isExported: true, indent }
}

function matchCMacro(line: string, indent: number): Signature | null {
  const m = line.match(/^#define\s+(\w+)(?:\(([^)]*)\))?/)
  if (!m) return null
  return { kind: "macro", name: m[1]!, params: m[2] ?? "", returnType: "", isExported: true, indent }
}

function matchGeneric(line: string, indent: number): Signature | null {
  const m = line.match(/^(?:export\s+)?(?:public\s+)?(?:static\s+)?(?:async\s+)?(?:function|class|struct|enum|interface|type|const|var|let)\s+(\w+)/)
  if (!m) return null
  const kw = line.match(/^(?:export\s+)?(?:public\s+)?(?:static\s+)?(?:async\s+)?(function|class|struct|enum|interface|type|const|var|let)/)
  return { kind: kw ? kw[1]! : "decl", name: m[1]!, params: "", returnType: "", isExported: line.startsWith("export "), indent }
}

function formatSignature(sig: Signature): string {
  const exportSym = sig.isExported ? "⊛ " : ""
  const indent = " ".repeat(sig.indent)
  switch (sig.kind) {
    case "fn":
    case "method": {
      const ret = sig.returnType ? ` → ${sig.returnType}` : ""
      return `${indent}${exportSym}${sig.name}(${sig.params})${ret}`
    }
    case "struct":
    case "class":
      return `${indent}cl ${exportSym}${sig.name}`
    case "interface":
    case "trait":
      return `${indent}if ${exportSym}${sig.name}`
    case "type":
    case "typedef":
      return `${indent}ty ${exportSym}${sig.name}`
    case "enum":
      return `${indent}en ${exportSym}${sig.name}`
    case "impl":
      return `${indent}im ${exportSym}${sig.name}`
    case "macro":
      return `${indent}mc ${exportSym}${sig.name}(${sig.params})`
    case "const":
    case "var":
    case "let":
      return `${indent}val ${exportSym}${sig.name}`
    default:
      return `${indent}${sig.kind} ${sig.name}`
  }
}

// ── Session Cache ───────────────────────────────────────────────────────────────

interface CacheEntry {
  content: string
  hash: string
  lineCount: number
  tokens: number
  readCount: number
  label: string
}

class SessionCache {
  private entries = new Map<string, CacheEntry>()
  private nextLabel = 1
  private readonly MAX_TOKENS = 500_000

  get(absPath: string): CacheEntry | undefined {
    return this.entries.get(absPath)
  }

  upsert(absPath: string, content: string): CacheEntry {
    const hash = this.md5(content)
    const existing = this.entries.get(absPath)

    if (existing) {
      existing.content = content
      existing.hash = hash
      existing.lineCount = content.split("\n").length
      existing.tokens = countTokens(content)
      existing.readCount++
      return existing
    }

    const entry: CacheEntry = {
      content,
      hash,
      lineCount: content.split("\n").length,
      tokens: countTokens(content),
      readCount: 1,
      label: `F${this.nextLabel++}`,
    }
    this.entries.set(absPath, entry)
    this.evict()
    return entry
  }

  checkFreshness(absPath: string, currentContent: string): { unchanged: boolean; entry: CacheEntry } {
    const currentHash = this.md5(currentContent)
    const existing = this.entries.get(absPath)
    if (existing && existing.hash === currentHash) {
      existing.readCount++
      return { unchanged: true, entry: existing }
    }
    const entry = this.upsert(absPath, currentContent)
    return { unchanged: false, entry }
  }

  private md5(content: string): string {
    return crypto.createHash("md5").update(content).digest("hex").slice(0, 16)
  }

  private evict() {
    let total = 0
    for (const e of this.entries.values()) total += e.tokens
    if (total <= this.MAX_TOKENS) return
    const sorted = [...this.entries.entries()].sort((a, b) => a[1].readCount - b[1].readCount)
    for (const [key, entry] of sorted) {
      if (total <= this.MAX_TOKENS) break
      total -= entry.tokens
      this.entries.delete(key)
    }
  }
}

// ── Line Range Extraction ───────────────────────────────────────────────────────

function extractLineRange(content: string, rangeStr: string): string {
  const allLines = content.split("\n")
  const total = allLines.length
  const selected: string[] = []

  for (const part of rangeStr.split(",")) {
    const p = part.trim()
    if (!p) continue
    if (p.includes("-")) {
      const [startS, endS] = p.split("-")
      const start = Math.max(1, parseInt(startS ?? "1") || 1)
      const end = Math.min(total, parseInt(endS ?? String(total)) || total)
      for (let i = start; i <= end; i++) {
        selected.push(`${String(i).padStart(4)}| ${allLines[i - 1]}`)
      }
    } else {
      const n = parseInt(p)
      if (n >= 1 && n <= total) {
        selected.push(`${String(n).padStart(4)}| ${allLines[n - 1]}`)
      }
    }
  }

  return selected.length > 0 ? selected.join("\n") : "No lines matched the range."
}

// ── Diff Engine ─────────────────────────────────────────────────────────────────

interface EditOp {
  type: "keep" | "remove" | "add"
  oldLine: number
  newLine: number
  content: string
}

function computeEditScript(oldLines: string[], newLines: string[]): EditOp[] {
  const m = oldLines.length
  const n = newLines.length

  if (m * n > 10_000_000) return fallbackEditScript(oldLines, newLines)

  const stride = n + 1
  const dp = new Uint32Array((m + 1) * stride)

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (oldLines[i - 1] === newLines[j - 1]) {
        dp[i * stride + j] = dp[(i - 1) * stride + (j - 1)] + 1
      } else {
        const up = dp[(i - 1) * stride + j]
        const left = dp[i * stride + (j - 1)]
        dp[i * stride + j] = up >= left ? up : left
      }
    }
  }

  const ops: EditOp[] = []
  let i = m
  let j = n
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
      ops.push({ type: "keep", oldLine: i - 1, newLine: j - 1, content: oldLines[i - 1]! })
      i--
      j--
    } else if (j > 0 && (i === 0 || dp[i * stride + (j - 1)] >= dp[(i - 1) * stride + j])) {
      ops.push({ type: "add", oldLine: -1, newLine: j - 1, content: newLines[j - 1]! })
      j--
    } else {
      ops.push({ type: "remove", oldLine: i - 1, newLine: -1, content: oldLines[i - 1]! })
      i--
    }
  }

  ops.reverse()
  return ops
}

function fallbackEditScript(oldLines: string[], newLines: string[]): EditOp[] {
  const ops: EditOp[] = []
  let i = 0
  let j = 0
  const m = oldLines.length
  const n = newLines.length

  while (i < m && j < n && oldLines[i] === newLines[j]) {
    ops.push({ type: "keep", oldLine: i, newLine: j, content: oldLines[i]! })
    i++
    j++
  }

  let oi = m - 1
  let ni = n - 1
  while (oi > i && ni > j && oldLines[oi] === newLines[ni]) {
    oi--
    ni--
  }

  for (; i <= oi; i++) {
    ops.push({ type: "remove", oldLine: i, newLine: -1, content: oldLines[i]! })
  }
  for (; j <= ni; j++) {
    ops.push({ type: "add", oldLine: -1, newLine: j, content: newLines[j]! })
  }

  i = oi + 1
  j = ni + 1
  while (i < m && j < n) {
    ops.push({ type: "keep", oldLine: i, newLine: j, content: oldLines[i]! })
    i++
    j++
  }

  return ops
}

function formatDiffHunks(
  ops: EditOp[],
  contextSize = 3,
): { hunks: string[]; added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const op of ops) {
    if (op.type === "add") added++
    if (op.type === "remove") removed++
  }

  if (added === 0 && removed === 0) return { hunks: [], added: 0, removed: 0 }

  const changeIdx: number[] = []
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.type !== "keep") changeIdx.push(i)
  }

  const hunks: string[] = []
  let hunkStart = Math.max(0, changeIdx[0]! - contextSize)

  for (let ci = 0; ci < changeIdx.length; ci++) {
    const isLast = ci === changeIdx.length - 1
    const gapToNext = !isLast ? changeIdx[ci + 1]! - changeIdx[ci]! : Infinity

    if (gapToNext > contextSize * 2 + 1 || isLast) {
      const hunkEnd = Math.min(ops.length, changeIdx[ci]! + contextSize + 1)
      const lines: string[] = []

      for (let k = hunkStart; k < hunkEnd; k++) {
        const op = ops[k]!
        switch (op.type) {
          case "keep": {
            const ln = op.newLine >= 0 ? String(op.newLine + 1).padStart(4) : "    "
            lines.push(` ${ln}| ${op.content}`)
            break
          }
          case "add":
            lines.push(`+${String(op.newLine + 1).padStart(4)}| ${op.content}`)
            break
          case "remove":
            lines.push(`-${String(op.oldLine + 1).padStart(4)}| ${op.content}`)
            break
        }
      }

      hunks.push(lines.join("\n"))
      if (!isLast) {
        hunkStart = Math.max(0, changeIdx[ci + 1]! - contextSize)
      }
    }
  }

  return { hunks, added, removed }
}

// ── File Collection (for overview — stat only, no content reading) ──────────────

interface FileInfo {
  rel: string
  abs: string
  sizeKB: number
  estTokens: number
}

const SOURCE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".rs", ".go", ".py", ".c", ".h",
  ".cpp", ".hpp", ".cc", ".cxx", ".java", ".rb", ".php", ".swift",
  ".kt", ".scala", ".zig", ".nim", ".lua", ".sh", ".bash",
  ".md", ".json", ".yaml", ".yml", ".toml", ".sql", ".proto",
])

const IGNORE_DIRS = new Set([
  "node_modules", ".git", ".svn", ".hg",
  "dist", "build", "target", ".next", ".nuxt",
  "__pycache__", ".pytest_cache", "vendor", ".venv",
  ".idea", ".vscode", ".vs",
])

const MAX_DEPTH = 8
const MAX_FILES = 1000

function collectFilesFast(root: string): { files: FileInfo[]; truncated: boolean } {
  const files: FileInfo[] = []
  let truncated = false

  function walk(dir: string, depth: number) {
    if (depth > MAX_DEPTH || files.length >= MAX_FILES) {
      truncated = true
      return
    }

    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (files.length >= MAX_FILES) {
        truncated = true
        return
      }

      if (entry.isDirectory()) {
        if (IGNORE_DIRS.has(entry.name)) continue
        walk(path.join(dir, entry.name), depth + 1)
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name)
        if (!SOURCE_EXTENSIONS.has(ext)) continue
        const full = path.join(dir, entry.name)
        let stat: fs.Stats
        try {
          stat = fs.statSync(full)
        } catch {
          continue
        }
        files.push({
          rel: path.relative(root, full),
          abs: full,
          sizeKB: Math.round(stat.size / 102.4) / 10,
          estTokens: Math.round(stat.size / 3.5),
        })
      }
    }
  }

  walk(root, 0)
  return { files, truncated }
}

// ── Mode Processing ─────────────────────────────────────────────────────────────

function processMode(
  content: string,
  mode: string,
  short: string,
  ext: string,
  filePath: string,
): string {
  const lineCount = content.split("\n").length
  const originalTokens = countTokens(content)

  switch (mode) {
    case "full": {
      return `${short} ${lineCount}L ${originalTokens} tok\n${content}`
    }

    case "signatures": {
      const sigs = extractSignatures(content, ext)
      if (sigs.length === 0) {
        return `${short} ${lineCount}L  (no signatures extracted)`
      }
      const lines = sigs.map(s => formatSignature(s))
      const output = `${short} ${lineCount}L  ${sigs.length} symbols\n${lines.join("\n")}`
      const sent = countTokens(output)
      return `${output}\n${formatSavings(originalTokens, sent)}\n  ctx_read("${filePath}", mode="full") for source`
    }

    case "map": {
      const sigs = extractSignatures(content, ext)
      const topLevel = sigs.filter(s => s.indent === 0)
      if (topLevel.length === 0) {
        return `${short} ${lineCount}L  (no top-level symbols)`
      }
      const lines = topLevel.map(s => formatSignature(s))
      const output = `${short} ${lineCount}L  ${topLevel.length} top-level symbols\n${lines.join("\n")}`
      const sent = countTokens(output)
      return `${output}\n${formatSavings(originalTokens, sent)}`
    }

    case "reference": {
      const output = `${short}  ${lineCount}L  ${originalTokens} tok  (${ext})`
      const sent = countTokens(output)
      return `${output}\n${formatSavings(originalTokens, sent)}`
    }

    case "auto": {
      if (lineCount <= 40) {
        return `${short} ${lineCount}L ${originalTokens} tok\n${content}`
      }
      const sigs = extractSignatures(content, ext)
      if (sigs.length > 0) {
        const lines = sigs.map(s => formatSignature(s))
        const output = `${short} ${lineCount}L  ${sigs.length} symbols (auto)\n${lines.join("\n")}`
        const sent = countTokens(output)
        return `${output}\n${formatSavings(originalTokens, sent)}\n  ctx_read("${filePath}", mode="full") for source`
      }
      return `${short} ${lineCount}L ${originalTokens} tok\n${content}`
    }

    default:
      return `${short} ${lineCount}L ${originalTokens} tok\n${content}`
  }
}

// ── Plugin ──────────────────────────────────────────────────────────────────────

export default async function (): Promise<Plugin> {
  const cache = new SessionCache()

  function md5(content: string): string {
    return crypto.createHash("md5").update(content).digest("hex").slice(0, 16)
  }

  function resolvePath(root: string, input: string): { rel: string; abs: string } | null {
    const absRoot = path.resolve(root)
    const absPath = path.resolve(absRoot, input)
    const relPath = path.relative(absRoot, absPath)
    if (relPath.startsWith("..") || path.isAbsolute(relPath)) return null
    return { rel: relPath, abs: absPath }
  }

  function readFile(absPath: string): string | null {
    try {
      return fs.readFileSync(absPath, "utf-8")
    } catch {
      return null
    }
  }

  function doRead(filePath: string, mode: string, root: string): string {
    const resolved = resolvePath(root, filePath)
    if (!resolved) return `ERROR: File '${filePath}' is outside the project root.`

    const content = readFile(resolved.abs)
    if (content === null) return `ERROR: Cannot read '${filePath}'.`

    const { unchanged, entry } = cache.checkFreshness(resolved.abs, content)

    if (unchanged && mode === "full") {
      return `${entry.label}=${filePath} cached ${entry.lineCount}L ${entry.tokens} tok  [already in context]`
    }

    const short = path.basename(resolved.rel)
    const ext = path.extname(resolved.abs).slice(1)
    return processMode(content, mode, short, ext, filePath)
  }

  function doReadLines(filePath: string, range: string, root: string): string {
    const resolved = resolvePath(root, filePath)
    if (!resolved) return `ERROR: File '${filePath}' is outside the project root.`

    const content = readFile(resolved.abs)
    if (content === null) return `ERROR: Cannot read '${filePath}'.`

    cache.upsert(resolved.abs, content)

    const short = path.basename(resolved.rel)
    const lineCount = content.split("\n").length
    const extracted = extractLineRange(content, range)
    return `${short} ${lineCount}L  lines:${range}\n${extracted}`
  }

  function doMultiRead(paths: string[], mode: string, root: string): string {
    const results: string[] = []
    let totalOriginal = 0
    let totalSent = 0

    for (const p of paths) {
      const resolved = resolvePath(root, p)
      if (!resolved) {
        results.push(`---\nERROR: '${p}' outside project root`)
        continue
      }

      const content = readFile(resolved.abs)
      if (content === null) {
        results.push(`---\nERROR: Cannot read '${p}'`)
        continue
      }

      const { unchanged, entry } = cache.checkFreshness(resolved.abs, content)
      totalOriginal += entry.tokens

    if (unchanged && mode === "full") {
        const marker = `${entry.label}=${p} cached ${entry.lineCount}L  [already in context]`
        results.push(marker)
        totalSent += countTokens(marker)
        continue
      }

      const short = path.basename(resolved.rel)
      const ext = path.extname(resolved.abs).slice(1)
      const output = processMode(content, mode, short, ext, p)
      results.push(output)
      totalSent += countTokens(output)
    }

    const saved = totalOriginal - totalSent
    const summary = `\n---\n${paths.length} files  ${totalOriginal} → ${totalSent} tok  saved ${saved}`
    return results.join("\n---\n") + summary
  }

  function doDelta(filePath: string, root: string): string {
    const resolved = resolvePath(root, filePath)
    if (!resolved) return `ERROR: File '${filePath}' is outside the project root.`

    const content = readFile(resolved.abs)
    if (content === null) return `ERROR: Cannot read '${filePath}'.`

    const short = path.basename(resolved.rel)
    const cached = cache.get(resolved.abs)

    if (!cached) {
      cache.upsert(resolved.abs, content)
      const tokens = countTokens(content)
      return `${short} [delta] first read — cached ${content.split("\n").length}L ${tokens} tok\nUse ctx_delta again after edits to see changes.`
    }

    const oldContent = cached.content
    const currentHash = md5(content)
    const unchanged = cached.hash === currentHash

    if (unchanged) {
      cached.readCount++
      return `${cached.label}=${filePath} [delta] unchanged since last read`
    }

    cache.upsert(resolved.abs, content)
    const entry = cache.get(resolved.abs)!

    const oldLines = oldContent.split("\n")
    const newLines = content.split("\n")
    const ops = computeEditScript(oldLines, newLines)
    const { hunks, added, removed } = formatDiffHunks(ops)

    if (hunks.length === 0) {
      return `${entry.label}=${filePath} [delta] no changes`
    }

    const fullTokens = countTokens(content)
    const diffTokens = countTokens(hunks.join("\n"))
    const diffPct = Math.max(0, Math.round(((fullTokens - diffTokens) / fullTokens) * 100))

    const header = `${entry.label}=${filePath} [delta] +${added}/-${removed} lines  ${diffTokens}/${fullTokens} tok${diffPct > 0 ? `, ${diffPct}% saved` : ""}`
    return `${header}\n${hunks.join("\n---\n")}`
  }

  function doOutline(filePath: string, kind: string | undefined, root: string): string {
    const resolved = resolvePath(root, filePath)
    if (!resolved) return `ERROR: File '${filePath}' is outside the project root.`

    const content = readFile(resolved.abs)
    if (content === null) return `ERROR: Cannot read '${filePath}'.`

    cache.upsert(resolved.abs, content)

    const short = path.basename(resolved.rel)
    const ext = path.extname(resolved.abs).slice(1)
    const sigs = extractSignatures(content, ext)

    const filtered = kind && kind !== "all" ? sigs.filter(s => s.kind === kind.toLowerCase()) : sigs

    if (filtered.length === 0) {
      return `${short} ${content.split("\n").length}L  (no symbols found)`
    }

    const lines = filtered.map(s => formatSignature(s))
    const output = `${short} ${content.split("\n").length}L  ${filtered.length} symbols${kind ? ` [filter: ${kind}]` : ""}\n${lines.join("\n")}`
    const sent = countTokens(output)
    return `${output}\n${formatSavings(countTokens(content), sent)}`
  }

  function doOverview(root: string): string {
    const { files, truncated } = collectFilesFast(root)

    if (files.length === 0) return "PROJECT OVERVIEW  (no source files found)"

    const byDir = new Map<string, FileInfo[]>()
    for (const f of files) {
      const dir = path.dirname(f.rel)
      const bucket = byDir.get(dir) ?? []
      bucket.push(f)
      byDir.set(dir, bucket)
    }

    const lines: string[] = []
    const projectName = root.split("/").pop() ?? root
    lines.push(`PROJECT OVERVIEW  ${files.length} files${truncated ? " (truncated)" : ""} — ${projectName}`)
    lines.push("")

    const sortedDirs = [...byDir.keys()].sort()
    for (const dir of sortedDirs) {
      const dirFiles = byDir.get(dir)!
      const display = dir === "." ? "./" : dir + "/"
      const names = dirFiles.map(f => {
        const base = path.basename(f.rel)
        return f.sizeKB >= 1 ? `${base} (${f.sizeKB}K)` : base
      })
      if (names.length <= 6) {
        lines.push(`  ${display}  ${names.join("  ")}`)
      } else {
        lines.push(`  ${display}  ${names.slice(0, 4).join("  ")}  +${names.length - 4} more`)
      }
    }

    const totalSize = files.reduce((s, f) => s + f.sizeKB, 0)
    const totalTokens = files.reduce((s, f) => s + f.estTokens, 0)
    lines.push("")
    lines.push(`Total: ${files.length} files, ${Math.round(totalSize)}KB, ~${totalTokens} tok`)

    return lines.join("\n")
  }

  return {
    tool: {
      ctx_read: tool({
        description:
          'Read a file with token-aware caching. Modes: full, signatures (symbol list), map (top-level overview), reference (metadata only), auto (full if small, signatures if large). Re-reads of unchanged files in "full" mode return a ~13-token cache marker. All paths relative to project root.',
        args: {
          file: tool.schema.string().describe("Relative path to the file"),
          mode: tool
            .schema
            .enum(["full", "signatures", "map", "reference", "auto"])
            .optional()
            .describe("Read mode (default: full)"),
          lines: tool
            .schema
            .string()
            .optional()
            .describe("Line range to extract, e.g. '1-20' or '5,10-15'. Overrides mode."),
        },
        execute: async (args, { directory }) => {
          const root = directory ?? "."
          if (args.lines) return doReadLines(args.file, args.lines, root)
          return doRead(args.file, args.mode ?? "full", root)
        },
      }),

      ctx_multi_read: tool({
        description:
          "Read multiple files in a single call. Same modes as ctx_read. Each file individually benefits from caching. Paths are relative to project root.",
        args: {
          files: tool
            .schema
            .array(tool.schema.string())
            .describe("Array of relative file paths to read"),
          mode: tool
            .schema
            .enum(["full", "signatures", "map", "reference", "auto"])
            .optional()
            .describe("Read mode for all files (default: full)"),
        },
        execute: async (args, { directory }) => {
          const root = directory ?? "."
          return doMultiRead(args.files, args.mode ?? "full", root)
        },
      }),

      ctx_delta: tool({
        description:
          "Read only what changed since the last read. First call caches the file. Subsequent calls return a diff (only changed hunks with context). Saves 80-99% tokens vs re-reading the full file after edits. Paths relative to project root.",
        args: {
          file: tool.schema.string().describe("Relative path to the file"),
        },
        execute: async (args, { directory }) => {
          const root = directory ?? "."
          return doDelta(args.file, root)
        },
      }),

      ctx_outline: tool({
        description:
          "List all top-level symbols in a file, grouped by kind. Much fewer tokens than reading the full file. Filter by kind (fn, struct, class, enum, type, const, macro, typedef).",
        args: {
          file: tool.schema.string().describe("Relative path to the file"),
          kind: tool
            .schema
            .string()
            .optional()
            .describe("Filter by symbol kind (fn, struct, class, enum, type, const, macro, typedef)"),
        },
        execute: async (args, { directory }) => {
          const root = directory ?? "."
          return doOutline(args.file, args.kind, root)
        },
      }),

      ctx_overview: tool({
        description:
          "Get a compact project overview: file tree grouped by directory with size estimates. Uses stat only (no file reading). Use instead of ctx_read to map the project cheaply.",
        args: {},
        execute: async (_, { directory }) => {
          const root = directory ?? "."
          return doOverview(root)
        },
      }),
    },
  }
}
