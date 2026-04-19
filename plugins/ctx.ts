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

const KNOWN_SOURCE_EXTS = new Set(["c", "h", "rs", "ts", "tsx", "js", "jsx", "py", "go", "java", "cpp", "hpp", "cc", "cxx", "kt", "swift", "zig"])

const SIGNATURE_LEGEND = "Legend: ⊛=exported  mc=macro  cl=class/struct  en=enum  ty=typedef  if=interface  im=impl"

function filterSignatures(sigs: Signature[], ext: string): Signature[] {
  return sigs.filter(s => {
    if (s.kind === "const" || s.kind === "var" || s.kind === "let") return false
    if ((ext === "c" || ext === "h") && s.kind === "fn" && s.indent > 0) return false
    return true
  })
}

interface JoinedLine {
  text: string
  indent: number
}

function joinCContinuations(lines: string[]): JoinedLine[] {
  const result: JoinedLine[] = []
  let buffer = ""
  let bufferIndent = 0
  let parenDepth = 0

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue

    if (parenDepth > 0) {
      buffer += " " + trimmed
    } else {
      if (buffer) result.push({ text: buffer, indent: bufferIndent })
      buffer = trimmed
      bufferIndent = line.length - line.trimStart().length
    }

    for (const ch of trimmed) {
      if (ch === "(") parenDepth++
      else if (ch === ")") parenDepth--
    }
  }

  if (buffer) result.push({ text: buffer, indent: bufferIndent })
  return result
}

function extractSignatures(content: string, ext: string): Signature[] {
  const sigs: Signature[] = []

  if (ext === "c" || ext === "h" || ext === "cpp" || ext === "hpp" || ext === "cc" || ext === "cxx") {
    const joined = joinCContinuations(content.split("\n"))
    for (const { text, indent } of joined) {
      const sig = matchCFn(text, indent)
        ?? matchCStruct(text, indent)
        ?? matchCEnum(text, indent)
        ?? matchCTypedef(text, indent)
        ?? matchCMacro(text, indent)
      if (sig) sigs.push(sig)
    }
    return sigs
  }

  const lines = content.split("\n")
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
    default:
      return `${indent}${sig.kind} ${exportSym}${sig.name}`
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
  private _totalTokensConsumed = 0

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

  addConsumed(tokens: number) {
    this._totalTokensConsumed += tokens
  }

  get totalConsumed(): number {
    return this._totalTokensConsumed
  }

  get size(): number {
    return this.entries.size
  }

  get cachedTokens(): number {
    let total = 0
    for (const e of this.entries.values()) total += e.tokens
    return total
  }

  stats(): string {
    return `Cache: ${this.entries.size} files, ~${this.cachedTokens} tok stored, ${this._totalTokensConsumed} tok consumed this session`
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
      const dashParts = p.split("-")
      const start = Math.max(1, parseInt(dashParts[0]!) || 1)
      const endStr = dashParts[1]
      const end = (endStr === undefined || endStr === "")
        ? total
        : Math.min(total, parseInt(endStr) || total)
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

const VALID_MODES = ["full", "signatures", "map", "reference", "auto"] as const
type ValidMode = typeof VALID_MODES[number]

function validateMode(mode: string): ValidMode {
  if ((VALID_MODES as readonly string[]).includes(mode)) return mode as ValidMode
  throw new Error(`Invalid mode '${mode}'. Valid modes: ${VALID_MODES.join(", ")}`)
}

function processMode(
  content: string,
  mode: ValidMode,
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
      const raw = extractSignatures(content, ext)
      const sigs = filterSignatures(raw, ext)
      if (sigs.length === 0) {
        return `${short} ${lineCount}L  (no signatures extracted)`
      }
      const lines = sigs.map(s => formatSignature(s))
      const output = `${short} ${lineCount}L  ${sigs.length} symbols\n${SIGNATURE_LEGEND}\n${lines.join("\n")}`
      const sent = countTokens(output)
      return `${output}\n${formatSavings(originalTokens, sent)}\n  ctx_read("${filePath}", mode="full") for source`
    }

    case "map": {
      const raw = extractSignatures(content, ext)
      const topLevel = filterSignatures(raw, ext).filter(s => s.indent === 0)
      if (topLevel.length === 0) {
        return `${short} ${lineCount}L  (no top-level symbols)`
      }
      const lines = topLevel.map(s => formatSignature(s))
      const output = `${short} ${lineCount}L  ${topLevel.length} top-level symbols\n${SIGNATURE_LEGEND}\n${lines.join("\n")}`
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
      const raw = extractSignatures(content, ext)
      const sigs = filterSignatures(raw, ext)
      if (sigs.length > 0) {
        const lines = sigs.map(s => formatSignature(s))
        const output = `${short} ${lineCount}L  ${sigs.length} symbols (auto)\n${SIGNATURE_LEGEND}\n${lines.join("\n")}`
        const sent = countTokens(output)
        return `${output}\n${formatSavings(originalTokens, sent)}\n  ctx_read("${filePath}", mode="full") for source`
      }
      return `${short} ${lineCount}L ${originalTokens} tok\n${content}`
    }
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
    try {
      validateMode(mode)
    } catch (e) {
      return `ERROR: ${(e as Error).message}`
    }
    const validMode = mode as ValidMode
    const resolved = resolvePath(root, filePath)
    if (!resolved) return `ERROR: File '${filePath}' is outside the project root.`

    const content = readFile(resolved.abs)
    if (content === null) return `ERROR: Cannot read '${filePath}'.`

    const { unchanged, entry } = cache.checkFreshness(resolved.abs, content)

    if (unchanged && validMode === "full") {
      const marker = `cached:${entry.label} ${filePath} unchanged ${entry.lineCount}L ${entry.tokens}tok`
      cache.addConsumed(countTokens(marker))
      return marker
    }

    const short = path.basename(resolved.rel)
    const ext = path.extname(resolved.abs).slice(1)
    const output = processMode(content, validMode, short, ext, filePath)
    cache.addConsumed(countTokens(output))
    return output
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
    const output = `${short} ${lineCount}L  lines:${range}\n${extracted}`
    cache.addConsumed(countTokens(output))
    return output
  }

  interface FileRequest {
    file: string
    mode?: string
  }

  function isFileRequestArray(val: unknown): val is FileRequest[] {
    if (!Array.isArray(val)) return false
    if (val.length === 0) return false
    return typeof val[0] === "object" && val[0] !== null && "file" in (val[0] as Record<string, unknown>)
  }

  function doMultiRead(requests: unknown[], defaultMode: string, root: string): string {
    const items: FileRequest[] = isFileRequestArray(requests)
      ? (requests as FileRequest[])
      : (requests as string[]).map(f => ({ file: f }))

    const results: string[] = []
    let totalOriginal = 0
    let totalSent = 0
    const perFile: string[] = []

    for (const item of items) {
      const mode = validateMode(item.mode ?? defaultMode)
      const resolved = resolvePath(root, item.file)
      if (!resolved) {
        results.push(`---\nERROR: '${item.file}' outside project root`)
        continue
      }

      const content = readFile(resolved.abs)
      if (content === null) {
        results.push(`---\nERROR: Cannot read '${item.file}'`)
        continue
      }

      const { unchanged, entry } = cache.checkFreshness(resolved.abs, content)
      totalOriginal += entry.tokens

      if (unchanged && mode === "full") {
        const marker = `cached:${entry.label} ${item.file} unchanged ${entry.lineCount}L`
        results.push(marker)
        const markerTok = countTokens(marker)
        totalSent += markerTok
        perFile.push(`  ${item.file}: ${entry.tokens} → ${markerTok} tok (cache hit)`)
        continue
      }

      const short = path.basename(resolved.rel)
      const ext = path.extname(resolved.abs).slice(1)
      const output = processMode(content, mode, short, ext, item.file)
      results.push(output)
      const outputTok = countTokens(output)
      totalSent += outputTok
      perFile.push(`  ${item.file}: ${entry.tokens} → ${outputTok} tok (${mode})`)
    }

    const saved = totalOriginal - totalSent
    const pct = totalOriginal > 0 ? Math.round((saved / totalOriginal) * 100) : 0
    const summary = `\n---\n${items.length} files  ${totalOriginal} → ${totalSent} tok  saved ${pct}%\n${perFile.join("\n")}`
    const fullOutput = results.join("\n---\n") + summary
    cache.addConsumed(countTokens(fullOutput))
    return fullOutput
  }

  function doDelta(filePath: string, root: string, expandContext = 0): string {
    const resolved = resolvePath(root, filePath)
    if (!resolved) return `ERROR: File '${filePath}' is outside the project root.`

    const content = readFile(resolved.abs)
    if (content === null) return `ERROR: Cannot read '${filePath}'.`

    const short = path.basename(resolved.rel)
    const cached = cache.get(resolved.abs)

    if (!cached) {
      cache.upsert(resolved.abs, content)
      const tokens = countTokens(content)
      const msg = `${short} [delta] first read — cached ${content.split("\n").length}L ${tokens} tok\nUse ctx_delta again after edits to see changes.`
      cache.addConsumed(countTokens(msg))
      return msg
    }

    const oldContent = cached.content
    const currentHash = md5(content)
    const unchanged = cached.hash === currentHash

    if (unchanged) {
      cached.readCount++
      const msg = `cached:${cached.label} ${filePath} [delta] unchanged since last read`
      cache.addConsumed(countTokens(msg))
      return msg
    }

    cache.upsert(resolved.abs, content)
    const entry = cache.get(resolved.abs)!

    const oldLines = oldContent.split("\n")
    const newLines = content.split("\n")
    const ops = computeEditScript(oldLines, newLines)
    const ctxSize = expandContext > 0 ? expandContext : 3
    const { hunks, added, removed } = formatDiffHunks(ops, ctxSize)

    if (hunks.length === 0) {
      const msg = `${entry.label}=${filePath} [delta] no changes`
      cache.addConsumed(countTokens(msg))
      return msg
    }

    const fullTokens = countTokens(content)
    const diffTokens = countTokens(hunks.join("\n"))
    const diffPct = Math.max(0, Math.round(((fullTokens - diffTokens) / fullTokens) * 100))

    const header = `${entry.label}=${filePath} [delta] +${added}/-${removed} lines  ${diffTokens}/${fullTokens} tok${diffPct > 0 ? `, ${diffPct}% saved` : ""}`
    const output = `${header}\n${hunks.join("\n---\n")}`
    cache.addConsumed(countTokens(output))
    return output
  }

  function doOutline(filePath: string, kind: string | undefined, root: string): string {
    const resolved = resolvePath(root, filePath)
    if (!resolved) return `ERROR: File '${filePath}' is outside the project root.`

    const content = readFile(resolved.abs)
    if (content === null) return `ERROR: Cannot read '${filePath}'.`

    cache.upsert(resolved.abs, content)

    const short = path.basename(resolved.rel)
    const ext = path.extname(resolved.abs).slice(1)
    const lineCount = content.split("\n").length
    const originalTokens = countTokens(content)

    const raw = extractSignatures(content, ext)
    const sigs = filterSignatures(raw, ext)

    if (sigs.length === 0) {
      if (!KNOWN_SOURCE_EXTS.has(ext)) {
        const msg = `${short} ${lineCount}L  non-source file (.${ext}). Use ctx_read mode="full" to view content.`
        cache.addConsumed(countTokens(msg))
        return msg
      }
      const msg = `${short} ${lineCount}L  (no symbols found)`
      cache.addConsumed(countTokens(msg))
      return msg
    }

    const kindOrder = ["fn", "struct", "class", "enum", "typedef", "type", "interface", "trait", "macro", "impl"]
    const kindLabels: Record<string, string> = {
      fn: "Functions", struct: "Structs", class: "Classes", enum: "Enums",
      typedef: "Typedefs", type: "Types", interface: "Interfaces", trait: "Traits",
      macro: "Macros", impl: "Impls",
    }

    const groups = new Map<string, Signature[]>()
    for (const s of sigs) {
      if (kind && kind !== "all" && s.kind !== kind.toLowerCase()) continue
      const bucket = groups.get(s.kind) ?? []
      bucket.push(s)
      groups.set(s.kind, bucket)
    }

    if (groups.size === 0) {
      const msg = `${short} ${lineCount}L  (no '${kind}' symbols found)`
      cache.addConsumed(countTokens(msg))
      return msg
    }

    let exported = 0
    let local = 0
    for (const s of sigs) {
      if (kind && kind !== "all" && s.kind !== kind.toLowerCase()) continue
      if (s.isExported) exported++; else local++
    }

    const lines: string[] = []
    lines.push(`${short} (${lineCount}L, ~${originalTokens}tok)`)
    lines.push(SIGNATURE_LEGEND)

    for (const k of kindOrder) {
      const group = groups.get(k)
      if (!group) continue
      const names = group.map(s => `${s.isExported ? "⊛" : " "}${s.name}`).join(", ")
      lines.push(`  ${kindLabels[k] ?? k} (${group.length}): ${names}`)
    }

    lines.push(`  Exported: ${exported}  Static: ${local}`)

    const output = lines.join("\n")
    const sent = countTokens(output)
    cache.addConsumed(sent)
    return `${output}\n${formatSavings(originalTokens, sent)}`
  }

  function doOverview(root: string, depth?: number, filterPath?: string): string {
    const { files, truncated } = collectFilesFast(root)

    if (files.length === 0) return "PROJECT OVERVIEW  (no source files found)"

    let filteredFiles = files
    if (filterPath) {
      const prefix = filterPath.replace(/\/+$/, "").replace(/\\/g, "/")
      filteredFiles = files.filter(f => {
        const normalized = f.rel.replace(/\\/g, "/")
        return normalized === prefix || normalized.startsWith(prefix + "/")
      })
    }

    if (depth && depth >= 1) {
      const normFilter = filterPath ? filterPath.replace(/\/+$/, "").replace(/\\/g, "/") : ""
      const depthPrefix = normFilter && normFilter !== "." ? normFilter.split("/").length : 0
      filteredFiles = filteredFiles.filter(f => {
        const dir = path.dirname(f.rel)
        const dirDepth = dir === "." ? 0 : dir.split(path.sep).length
        return (dirDepth - depthPrefix) < depth
      })
    }

    if (filteredFiles.length === 0) return "PROJECT OVERVIEW  (no files match filter)"

    const extCounts = new Map<string, number>()
    for (const f of filteredFiles) {
      const ext = path.extname(f.rel) || "other"
      extCounts.set(ext, (extCounts.get(ext) ?? 0) + 1)
    }
    const sortedExts = [...extCounts.entries()].sort((a, b) => b[1] - a[1])
    const extSummary = sortedExts.map(([ext, count]) => `${count} ${ext}`).join(", ")

    const byDir = new Map<string, FileInfo[]>()
    for (const f of filteredFiles) {
      const dir = path.dirname(f.rel)
      const bucket = byDir.get(dir) ?? []
      bucket.push(f)
      byDir.set(dir, bucket)
    }

    const lines: string[] = []
    const projectName = root.split("/").pop() ?? root
    lines.push(`PROJECT OVERVIEW  ${filteredFiles.length} files${truncated ? " (truncated)" : ""} — ${projectName}`)
    lines.push(`Extensions: ${extSummary}`)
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

    const totalSize = filteredFiles.reduce((s, f) => s + f.sizeKB, 0)
    const totalTokens = filteredFiles.reduce((s, f) => s + f.estTokens, 0)
    lines.push("")
    lines.push(`Total: ${filteredFiles.length} files, ${Math.round(totalSize)}KB, ~${totalTokens} tok`)

    const output = lines.join("\n")
    cache.addConsumed(countTokens(output))
    return output
  }

  return {
    tool: {
      ctx_read: tool({
        description:
          'Read a file with token-aware caching. Modes: full, signatures (symbol list), map (top-level overview), reference (metadata only), auto (full if small, signatures if large). Re-reads of unchanged files in "full" mode return a ~13-token cache marker. Supports open-ended line ranges like "20-". All paths relative to project root.',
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
            .describe("Line range to extract, e.g. '1-20', '5,10-15', or '20-' for line 20 to EOF. Overrides mode."),
        },
        execute: async (args, { directory }) => {
          const root = directory ?? "."
          if (args.lines) return doReadLines(args.file, args.lines, root)
          return doRead(args.file, args.mode ?? "full", root)
        },
      }),

      ctx_multi_read: tool({
        description:
          "Read multiple files in a single call. Accepts either an array of paths (all same mode) or array of {file, mode?} objects for per-file modes. Each file individually benefits from caching. Paths are relative to project root.",
        args: {
          files: tool
            .schema
            .array(tool.schema.any())
            .describe("Array of paths (strings) or {file, mode?} objects for per-file modes"),
          mode: tool
            .schema
            .enum(["full", "signatures", "map", "reference", "auto"])
            .optional()
            .describe("Default read mode when files is a string array or per-file mode is omitted (default: full)"),
        },
        execute: async (args, { directory }) => {
          const root = directory ?? "."
          return doMultiRead(args.files, args.mode ?? "full", root)
        },
      }),

      ctx_delta: tool({
        description:
          "Read only what changed since the last read. First call caches the file and returns instructions. Subsequent calls return a diff (only changed hunks with context). Saves 80-99% tokens vs re-reading the full file after edits. Paths relative to project root.",
        args: {
          file: tool.schema.string().describe("Relative path to the file"),
          context: tool
            .schema
            .number()
            .optional()
            .describe("Lines of context around each change (default: 3, use 10 for expanded view)"),
        },
        execute: async (args, { directory }) => {
          const root = directory ?? "."
          return doDelta(args.file, root, args.context ?? 0)
        },
      }),

      ctx_outline: tool({
        description:
          "Hierarchical symbol outline: groups symbols by kind (functions, structs, enums, etc.) with counts, exported/static tallies, and annotation legend. Different from ctx_read signatures which shows a flat list. Filter by kind.",
        args: {
          file: tool.schema.string().describe("Relative path to the file"),
          kind: tool
            .schema
            .string()
            .optional()
            .describe("Filter by symbol kind (fn, struct, class, enum, type, macro, typedef)"),
        },
        execute: async (args, { directory }) => {
          const root = directory ?? "."
          return doOutline(args.file, args.kind, root)
        },
      }),

      ctx_overview: tool({
        description:
          "Get a compact project overview: file tree grouped by directory with size estimates and extension summary. Uses stat only (no file reading). Supports depth limit and path filtering for large projects.",
        args: {
          depth: tool
            .schema
            .number()
            .optional()
            .describe("Max directory depth to show (1 = root files only, 2 = one level of subdirs)"),
          path: tool
            .schema
            .string()
            .optional()
            .describe("Filter to a subdirectory (e.g. 'src/core')"),
        },
        execute: async (args, { directory }) => {
          const root = directory ?? "."
          return doOverview(root, args.depth, args.path)
        },
      }),
    },
  }
}
