import * as fs from "node:fs"
import * as path from "node:path"
import type { Plugin } from "@opencode-ai/plugin"
import { tool } from "@opencode-ai/plugin"

// ── Token Counting ───────────────────────────────────────────────────────────

function countTokens(content: string): number {
  let n = 0
  let inWord = false
  for (const ch of content) {
    if (ch === " " || ch === "\n" || ch === "\r" || ch === "\t") {
      inWord = false
    } else {
      if (!inWord) n++
      inWord = true
    }
  }
  return n
}

function formatSavings(original: number, compressed: number): string {
  if (original === 0) return ""
  const saved = original - compressed
  const pct = Math.round((saved / original) * 100)
  if (pct === 0) return `  full: ${original} tok`
  return `  ${original} → ${compressed} tok  -${pct}%`
}

// ── Signature Extraction ──────────────────────────────────────────────────────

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

    if (ext === "rs") {
      const fn = matchRustFn(trimmed, indent)
      if (fn) { sigs.push(fn); continue }
      const s = matchRustStruct(trimmed, indent)
      if (s) { sigs.push(s); continue }
      const e = matchRustEnum(trimmed, indent)
      if (e) { sigs.push(e); continue }
      const t = matchRustTrait(trimmed, indent)
      if (t) { sigs.push(t); continue }
      const im = matchRustImpl(trimmed, indent)
      if (im) { sigs.push(im); continue }
    } else if (ext === "ts" || ext === "tsx" || ext === "js" || ext === "jsx") {
      const fn = matchTsFn(trimmed, indent)
      if (fn) { sigs.push(fn); continue }
      const c = matchTsClass(trimmed, indent)
      if (c) { sigs.push(c); continue }
      const iface = matchTsInterface(trimmed, indent)
      if (iface) { sigs.push(iface); continue }
      const type_ = matchTsType(trimmed, indent)
      if (type_) { sigs.push(type_); continue }
    } else if (ext === "py") {
      const fn = matchPyFn(trimmed, indent)
      if (fn) { sigs.push(fn); continue }
      const cls = matchPyClass(trimmed, indent)
      if (cls) { sigs.push(cls); continue }
    } else if (ext === "go") {
      const fn = matchGoFn(trimmed, indent)
      if (fn) { sigs.push(fn); continue }
    }

    // Generic fallbacks
    const generic = matchGeneric(trimmed, indent)
    if (generic) sigs.push(generic)
  }

  return sigs
}

function matchRustFn(line: string, indent: number): Signature | null {
  const m = line.match(/^(?:pub\s+)?(?:async\s+)?fn\s+(\w+)\s*(?:<[^>]*>)?\s*\(([^)]*)\)(?:\s*->\s*([^@{]+))?/)
  if (!m) return null
  return {
    kind: "fn",
    name: m[1]!,
    params: m[2] ?? "",
    returnType: (m[3] ?? "").trim(),
    isExported: line.startsWith("pub "),
    indent,
  }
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
  const m = line.match(/^(?:def\s+(\w+)\s*\(([^)]*)\))/)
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

function matchGeneric(line: string, indent: number): Signature | null {
  const m = line.match(/^(?:export\s+)?(?:public\s+)?(?:static\s+)?(?:async\s+)?(?:function|class|struct|enum|interface|type|const|var|let)\s+(\w+)/)
  if (!m) return null
  const kw = line.match(/^(?:export\s+)?(?:public\s+)?(?:static\s+)?(?:async\s+)?(function|class|struct|enum|interface|type|const|var|let)/)
  return {
    kind: kw ? kw[1]! : "decl",
    name: m[1]!,
    params: "",
    returnType: "",
    isExported: line.startsWith("export "),
    indent,
  }
}

function formatSignature(sig: Signature, compact = true): string {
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
      return `${indent}ty ${exportSym}${sig.name}`
    case "enum":
      return `${indent}en ${exportSym}${sig.name}`
    case "impl":
      return `${indent}im ${exportSym}${sig.name}`
    case "const":
    case "var":
    case "let":
      return `${indent}val ${exportSym}${sig.name}`
    default:
      return `${indent}${sig.kind} ${sig.name}`
  }
}

// ── Cache ────────────────────────────────────────────────────────────────────

interface CacheEntry {
  content: string
  tokens: number
  lineCount: number
  readCount: number
  sigs: Signature[]
}

// ── File Collection ──────────────────────────────────────────────────────────

interface CollectedFile {
  rel: string
  abs: string
  lineCount: number
  tokens: number
}

const MAX_DEPTH = 8
const MAX_FILES = 1000
const IGNORE_DIRS = new Set([
  "node_modules", ".git", ".svn", ".hg",
  "dist", "build", "target", ".next", ".nuxt",
  "__pycache__", ".pytest_cache", "vendor", ".venv",
  ".idea", ".vscode", ".vs",
])

function collectFiles(root: string): { files: CollectedFile[]; hitMaxDepth: boolean; hitMaxFiles: boolean } {
  const files: CollectedFile[] = []
  let hitMaxDepth = false
  let hitMaxFiles = false

  function walk(dir: string, depth: number) {
    if (depth > MAX_DEPTH || files.length >= MAX_FILES) {
      if (depth > MAX_DEPTH) hitMaxDepth = true
      if (files.length >= MAX_FILES) hitMaxFiles = true
      return
    }

    let entries: string[] = []
    try {
      entries = fs.readdirSync(dir)
    } catch { return }

    for (const name of entries) {
      if (IGNORE_DIRS.has(name)) continue
      const full = path.join(dir, name)
      let stat: fs.Stats
      try { stat = fs.statSync(full) } catch { continue }

      if (stat.isDirectory()) {
        walk(full, depth + 1)
      } else if (stat.isFile()) {
        if (files.length >= MAX_FILES) {
          hitMaxFiles = true
          return
        }
        const ext = path.extname(name)
        if ([".rs", ".ts", ".tsx", ".js", ".jsx", ".go", ".py", ".c", ".h", ".java", ".cpp", ".hpp", ".cc", ".cxx"].includes(ext)) {
          const content = fs.readFileSync(full, "utf-8")
          files.push({
            rel: path.relative(root, full),
            abs: full,
            lineCount: content.split("\n").length,
            tokens: countTokens(content),
          })
        }
      }
    }
  }

  walk(root, 0)
  return { files, hitMaxDepth, hitMaxFiles }
}

// ── Line Range Extraction ────────────────────────────────────────────────────

function extractLineRange(content: string, rangeStr: string): string {
  const allLines = content.split("\n")
  const total = allLines.length
  const selected: string[] = []

  for (const part of rangeStr.split(",")) {
    const p = part.trim()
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

// ── Mode Processing ──────────────────────────────────────────────────────────

function processMode(
  content: string,
  mode: string,
  filePath: string,
  short: string,
  ext: string,
): { output: string; resolvedMode: string } {
  const lineCount = content.split("\n").length
  const originalTokens = countTokens(content)

  switch (mode) {
    case "full": {
      const output = `${short} ${lineCount}L ${originalTokens} tok\n${content}`
      const sent = countTokens(output)
      return { output: `${output}\n${formatSavings(originalTokens, sent)}`, resolvedMode: "full" }
    }

    case "signatures": {
      const sigs = extractSignatures(content, ext)
      if (sigs.length === 0) {
        return { output: `${short} ${lineCount}L  (no signatures extracted)`, resolvedMode: "signatures" }
      }
      const lines = sigs.map(s => formatSignature(s))
      const output = `${short} ${lineCount}L  ${sigs.length} symbols\n${lines.join("\n")}`
      const sent = countTokens(output)
      return {
        output: `${output}\n${formatSavings(originalTokens, sent)}\n  ctx_read("${filePath}", mode="full") for source`,
        resolvedMode: "signatures",
      }
    }

    case "map": {
      const sigs = extractSignatures(content, ext)
      const topLevel = sigs.filter(s => s.indent === 0)
      const output = `${short} ${lineCount}L\n  ${topLevel.length} top-level symbols`
      for (const s of topLevel) {
        const line = `  ${formatSignature(s)}`
        if (s.returnType) {
          return {
            output: `${output}\n${line}`,
            resolvedMode: "map",
          }
        }
      }
      return { output: `${output}\n${formatSavings(originalTokens, countTokens(output))}`, resolvedMode: "map" }
    }

    case "reference": {
      const output = `${short}  ${lineCount} lines  ${originalTokens} tokens  (${ext})`
      const sent = countTokens(output)
      return { output: `${output}\n${formatSavings(originalTokens, sent)}`, resolvedMode: "reference" }
    }

    default: {
      if (mode.startsWith("lines:")) {
        const range = mode.slice(6)
        const extracted = extractLineRange(content, range)
        const output = `${short} ${lineCount}L  lines:${range}\n${extracted}`
        const sent = countTokens(extracted)
        return { output: `${output}\n${formatSavings(originalTokens, sent)}`, resolvedMode: mode }
      }
      // Unknown mode — fall back to full
      const output = `${short} ${lineCount}L ${originalTokens} tok\n${content}`
      const sent = countTokens(output)
      return { output: `${output}\n${formatSavings(originalTokens, sent)}`, resolvedMode: "full" }
    }
  }
}

// ── Plugin ───────────────────────────────────────────────────────────────────

interface CTXCache {
  files: Map<string, CacheEntry>
}

export default async function (): Promise<Plugin> {
  const cache: CTXCache = { files: new Map() }

  function resolveProjectFile(root: string, input: string): { rel: string; abs: string } | null {
    const absRoot = path.resolve(root)
    const absPath = path.resolve(absRoot, input)
    const relPath = path.relative(absRoot, absPath)
    if (relPath.startsWith("..") || path.isAbsolute(relPath)) return null
    return { rel: relPath, abs: absPath }
  }

  function readFresh(filePath: string): { content: string; tokens: number; lineCount: number } | null {
    try {
      const content = fs.readFileSync(filePath, "utf-8")
      return { content, tokens: countTokens(content), lineCount: content.split("\n").length }
    } catch {
      return null
    }
  }

  function ctxRead(filePath: string, mode: string, root: string): string {
    const resolved = resolveProjectFile(root, filePath)
    if (!resolved) return `ERROR: File '${filePath}' is outside the project root.`

    let entry = cache.files.get(resolved.abs)
    const isFresh = !entry

    if (isFresh) {
      const fresh = readFresh(resolved.abs)
      if (!fresh) return `ERROR: Cannot read '${filePath}'.`
      entry = { ...fresh, readCount: 0, sigs: extractSignatures(fresh.content, path.extname(resolved.abs).slice(1)) }
      cache.files.set(resolved.abs, entry)
    }

    entry.readCount++

    const short = path.basename(resolved.rel)
    const ext = path.extname(resolved.abs).slice(1)
    const effectiveMode = mode === "auto" ? "full" : mode

    if (effectiveMode === "full") {
      const output = `${short} ${entry.lineCount}L ${entry.tokens} tok\n${entry.content}`
      const sent = countTokens(output)
      return `${output}\n${formatSavings(entry.tokens, sent)}`
    }

    const { output, resolvedMode } = processMode(entry.content, effectiveMode, filePath, short, ext)
    return output
  }

  function ctxOutline(filePath: string, kind: string | undefined, root: string): string {
    const resolved = resolveProjectFile(root, filePath)
    if (!resolved) return `ERROR: File '${filePath}' is outside the project root.`

    const fresh = readFresh(resolved.abs)
    if (!fresh) return `ERROR: Cannot read '${filePath}'.`

    const short = path.basename(resolved.rel)
    const ext = path.extname(resolved.abs).slice(1)
    const sigs = extractSignatures(fresh.content, ext)

    const filtered = kind && kind !== "all"
      ? sigs.filter(s => s.kind === kind.toLowerCase())
      : sigs

    if (filtered.length === 0) {
      return `${short} ${fresh.lineCount}L  (no symbols found)`
    }

    const lines = filtered.map(s => formatSignature(s))
    const output = `${short} ${fresh.lineCount}L  ${filtered.length} symbols${kind ? ` [filter: ${kind}]` : ""}\n${lines.join("\n")}`
    const sent = countTokens(output)
    return `${output}\n${formatSavings(fresh.tokens, sent)}`
  }

  function ctxOverview(root: string): string {
    const { files, hitMaxDepth, hitMaxFiles } = collectFiles(root)

    if (files.length === 0) {
      return `PROJECT OVERVIEW  (no source files found)`
    }

    const byDir = new Map<string, CollectedFile[]>()
    for (const f of files) {
      const dir = path.dirname(f.rel)
      const bucket = byDir.get(dir) ?? []
      bucket.push(f)
      byDir.set(dir, bucket)
    }

    const lines: string[] = []
    lines.push(`PROJECT OVERVIEW  ${files.length} files  ${hitMaxDepth || hitMaxFiles ? "(truncated) " : ""}— ${root.split("/").pop()}`)
    lines.push("")

    const sortedDirs = [...byDir.keys()].sort()
    for (const dir of sortedDirs) {
      const dirFiles = byDir.get(dir)!
      const display = dir === "." ? "./" : dir + "/"
      const names = dirFiles.map(f => path.basename(f.rel))
      if (names.length <= 5) {
        lines.push(`  ${display}  ${names.join("  ")}`)
      } else {
        lines.push(`  ${display}  ${names.slice(0, 3).join("  ")}  +${names.length - 3} more`)
      }
    }

    const totalTokens = files.reduce((s, f) => s + f.tokens, 0)
    const totalLines = files.reduce((s, f) => s + f.lineCount, 0)
    lines.push("")
    lines.push(`Total: ${files.length} files, ${totalLines} lines, ${totalTokens} tokens`)
    if (hitMaxDepth) lines.push(`Note: traversal stopped at max depth ${MAX_DEPTH}`)
    if (hitMaxFiles) lines.push(`Note: file cap (${MAX_FILES}) reached — some files not shown`)

    return lines.join("\n")
  }

  return {
    tool: {
      ctx_read: tool({
        description:
          "Read a file from the project with token-aware caching and compression. Modes: full (complete file), signatures (symbol list), map (top-level overview), reference (metadata only), lines:N-M (range), auto (full). Re-reads within a session return cached content with a hint. All paths are relative to the project root.",
        args: {
          file: tool.schema.string().describe("Relative path to the file"),
          mode: tool
            .schema.enum(["full", "signatures", "map", "reference", "lines", "auto"])
            .optional()
            .describe("Read mode: full (default), signatures, map, reference, lines:N-M"),
        },
        execute: async (args, { directory }) => {
          const root = directory ?? "."
          return ctxRead(args.file, args.mode ?? "full", root)
        },
      }),

      ctx_outline: tool({
        description:
          "List all top-level symbols in a file with their signatures, grouped by kind. Much fewer tokens than reading the full file. Filter by kind (fn, struct, class, enum, type, const).",
        args: {
          file: tool.schema.string().describe("Relative path to the file"),
          kind: tool.schema.string().optional().describe("Filter by symbol kind (fn, struct, class, enum, type, const)"),
        },
        execute: async (args, { directory }) => {
          const root = directory ?? "."
          return ctxOutline(args.file, args.kind, root)
        },
      }),

      ctx_overview: tool({
        description: "Get a compact overview of the project: file tree grouped by directory with line/token counts. Use instead of ctx_read + full to map the project cheaply.",
        args: {},
        execute: async (_, { directory }) => {
          const root = directory ?? "."
          return ctxOverview(root)
        },
      }),
    },
  }
}
