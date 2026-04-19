import * as fs from "node:fs"
import { createRequire } from "node:module"
import * as path from "node:path"
import { Parser, Language, Query } from "web-tree-sitter"
import type { Plugin } from "@opencode-ai/plugin"
import { tool } from "@opencode-ai/plugin"

type Logger = {
  info(message: string, extra?: Record<string, unknown>): Promise<void>
  warn(message: string, extra?: Record<string, unknown>): Promise<void>
  error(message: string, extra?: Record<string, unknown>): Promise<void>
}

const require = createRequire(import.meta.url)

// ── Types ──────────────────────────────────────────────────────────────────

type SymbolKind = "function" | "struct" | "enum" | "typedef" | "macro" | "global"

interface Symbol {
  name: string
  kind: SymbolKind
  file: string
  startLine: number
  endLine: number
  startByte: number
  endByte: number
  signature: string
}

interface StructField {
  name: string
  type: string
  offsetLine: number
}

interface CallEdge {
  caller: string
  callee: string
  file: string
  line: number
}

interface IncludeEntry {
  file: string
  path: string
  isSystem: boolean
}

interface FileInfo {
  mtime: number
  symbols: Symbol[]
  calls: CallEdge[]
  includes: IncludeEntry[]
  structFields: Record<string, StructField[]>
}

interface ProjectIndex {
  version: 1
  projectRoot: string
  files: Record<string, FileInfo>
  nameIndex: Record<string, Symbol[]>
}

type FileScope = "src" | "vendor" | "other"

// ── Cache ──────────────────────────────────────────────────────────────────

const CACHE_DIR = path.join(
  process.env.XDG_CACHE_HOME ?? path.join(process.env.HOME!, ".cache"),
  "opencode-cindex",
)

const MAX_DEPTH = 8
const MAX_FILES = 5000

const IGNORE_DIRS = new Set([
  "node_modules", ".git", "build", "dist", "out", "target",
  "third_party", "external", "__pycache__", ".svn",
  "CMakeFiles", "autom4te.cache", "obj", "objdir", "Debug", "Release",
  "x86", "x64", "Win32", ".cache", ".vs", ".idea",
  ".github", ".circleci", ".vscode", ".eclipse", ".settings",
])

const VENDORED_NOISE_DIRS = new Set([
  "test", "tests", "example", "examples", "docs", "doc",
  "benchmark", "benchmarks", "sample", "samples", "demo", "demos",
])

function isIgnored(name: string, relDir = ""): boolean {
  if (IGNORE_DIRS.has(name)) return true

  const segments = relDir.split(path.sep).filter(Boolean)
  if (segments.includes("vendor") && VENDORED_NOISE_DIRS.has(name)) return true

  return false
}

function collectFiles(root: string): string[] {
  const files: string[] = []
  function walk(dir: string, depth: number, relDir: string) {
    if (depth > MAX_DEPTH || files.length >= MAX_FILES) return
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (files.length >= MAX_FILES) return
      if (isIgnored(entry.name, relDir)) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full, depth + 1, path.join(relDir, entry.name))
      else if (entry.isFile() && (entry.name.endsWith(".c") || entry.name.endsWith(".h"))) {
        files.push(full)
      }
    }
  }
  walk(root, 0, "")
  return files.sort((a, b) => compareFileRelevance(path.relative(root, a), path.relative(root, b)))
}

function fileScope(file: string): FileScope {
  const normalized = file.split(path.sep).join("/")
  if (normalized === "src" || normalized.startsWith("src/")) return "src"
  if (normalized === "vendor" || normalized.startsWith("vendor/")) return "vendor"
  return "other"
}

function fileRelevanceScore(file: string): number {
  const scope = fileScope(file)
  const extensionBonus = file.endsWith(".c") ? 0 : file.endsWith(".h") ? 1 : 2
  const scopeScore = scope === "src" ? 0 : scope === "vendor" ? 10 : 20
  return scopeScore + extensionBonus
}

function compareFileRelevance(a: string, b: string): number {
  return fileRelevanceScore(a) - fileRelevanceScore(b) || a.localeCompare(b)
}

function symbolRelevanceScore(symbol: Symbol): number {
  let score = fileRelevanceScore(symbol.file)
  if (symbol.kind === "function") score -= 2
  if (symbol.kind === "global") score += 1
  return score
}

function compareSymbols(a: Symbol, b: Symbol): number {
  return symbolRelevanceScore(a) - symbolRelevanceScore(b)
    || compareFileRelevance(a.file, b.file)
    || a.startLine - b.startLine
    || a.name.localeCompare(b.name)
}

function compareCallEdges(a: CallEdge, b: CallEdge): number {
  return compareFileRelevance(a.file, b.file)
    || a.line - b.line
    || a.caller.localeCompare(b.caller)
    || a.callee.localeCompare(b.callee)
}

function compareReferences(a: { file: string; line: number }, b: { file: string; line: number }): number {
  return compareFileRelevance(a.file, b.file) || a.line - b.line
}

function bestSymbolMatch(symbols: Symbol[], preferredKind?: SymbolKind): Symbol | undefined {
  const candidates = preferredKind ? symbols.filter((symbol) => symbol.kind === preferredKind) : symbols
  const pool = candidates.length > 0 ? candidates : symbols
  return [...pool].sort(compareSymbols)[0]
}

function cachePath(root: string): string {
  const stat = fs.statSync(root)
  const key = `${stat.dev.toString(16)}-${stat.ino.toString(16)}-${Buffer.from(root).toString("base64url")}`
  return path.join(CACHE_DIR, `${key}.json`)
}

function loadCache(root: string): ProjectIndex | null {
  const cp = cachePath(root)
  try {
    const data = fs.readFileSync(cp, "utf-8")
    const idx: ProjectIndex = JSON.parse(data)
    if (idx.version !== 1) return null
    if (idx.projectRoot !== root) return null
    idx.nameIndex = buildNameIndex(idx)
    return idx
  } catch { return null }
}

function saveCache(root: string, index: ProjectIndex): void {
  const cp = cachePath(root)
  try {
    fs.mkdirSync(path.dirname(cp), { recursive: true })
    fs.writeFileSync(cp, JSON.stringify(index), "utf-8")
  } catch { /* best effort */ }
}

function resolveProjectFile(root: string, input: string): { rel: string; abs: string } | null {
  const absRoot = path.resolve(root)
  const absPath = path.resolve(absRoot, input)
  const relPath = path.relative(absRoot, absPath)
  if (relPath.startsWith("..") || path.isAbsolute(relPath)) return null
  return { rel: relPath, abs: absPath }
}

function normalizeIndexedFile(root: string, input?: string): string | undefined {
  if (!input) return undefined
  return resolveProjectFile(root, input)?.rel
}

function collectCurrentFiles(root: string): { rel: string; abs: string; mtime: number }[] {
  return collectFiles(root).map((abs) => {
    const rel = path.relative(root, abs)
    const stat = fs.statSync(abs)
    return { rel, abs, mtime: stat.mtimeMs }
  })
}

function isCacheFresh(index: ProjectIndex, files: { rel: string; mtime: number }[]): boolean {
  const indexedFiles = Object.keys(index.files)
  if (indexedFiles.length !== files.length) return false
  for (const file of files) {
    const cached = index.files[file.rel]
    if (!cached || cached.mtime !== file.mtime) return false
  }
  return true
}

// ── Tree-sitter Parser ─────────────────────────────────────────────────────

let C: Language | null = null
let parser: Parser | null = null

let Q_FN: Query | null = null
let Q_STRUCT: Query | null = null
let Q_ENUM: Query | null = null
let Q_TYPEDEF: Query | null = null
let Q_TYPEDEF_ENUM: Query | null = null
let Q_TYPEDEF_STRUCT: Query | null = null
let Q_MACRO_OBJ: Query | null = null
let Q_MACRO_FN: Query | null = null
let Q_CALL: Query | null = null
let Q_INCLUDE: Query | null = null
let Q_STRUCT_NAMED: Query | null = null
let Q_STRUCT_ANON: Query | null = null

async function ensureInit(): Promise<void> {
  if (C && parser) return
  await Parser.init()
  const wasmPath = require.resolve("tree-sitter-c/tree-sitter-c.wasm")
  C = await Language.load(wasmPath)
  parser = new Parser()
  parser.setLanguage(C)

  Q_FN = new Query(C, "(function_definition) @fn")
  Q_STRUCT = new Query(C, "(struct_specifier name: (type_identifier) @name) @s")
  Q_ENUM = new Query(C, "(enum_specifier name: (type_identifier) @name) @e")
  Q_TYPEDEF = new Query(C, "(type_definition declarator: (type_identifier) @name) @td")
  Q_TYPEDEF_ENUM = new Query(C, "(type_definition type: (enum_specifier) @enum declarator: (type_identifier) @name) @td")
  Q_TYPEDEF_STRUCT = new Query(C, "(type_definition type: (struct_specifier body: (field_declaration_list)) @struct declarator: (type_identifier) @name) @td")
  Q_MACRO_OBJ = new Query(C, "(preproc_def name: (identifier) @name) @m")
  Q_MACRO_FN = new Query(C, "(preproc_function_def name: (identifier) @name) @m")
  Q_CALL = new Query(C, "(call_expression function: (_) @func) @call")
  Q_INCLUDE = new Query(C, "(preproc_include path: (_) @path) @inc")
  Q_STRUCT_NAMED = new Query(C, "(struct_specifier name: (type_identifier) @name body: (field_declaration_list) @body) @s")
  Q_STRUCT_ANON = new Query(C, "(type_definition type: (struct_specifier body: (field_declaration_list) @body) declarator: (type_identifier) @name) @td")
}

function findIdentifier(node: any): string | null {
  if (!node) return null
  if (node.type === "identifier" || node.type === "field_identifier") return node.text
  const d = node.childForFieldName("declarator")
  if (d) return findIdentifier(d)
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i)
    if (["parenthesized_declarator", "pointer_declarator", "init_declarator",
         "function_declarator", "array_declarator"].includes(child.type)) {
      const r = findIdentifier(child)
      if (r) return r
    }
  }
  return null
}

function collectDeclaratorNames(node: any): string[] {
  if (!node) return []
  if (node.type === "identifier" || node.type === "field_identifier") return [node.text]

  const declarator = node.childForFieldName("declarator")
  if (declarator) return collectDeclaratorNames(declarator)

  const names: string[] = []
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i)
    if (!child) continue
    if (child.type === "identifier" || child.type === "field_identifier") continue
    if (child.type.includes("declarator")) {
      names.push(...collectDeclaratorNames(child))
    }
  }
  return names
}

function hasParamList(node: any): boolean {
  if (!node) return false
  if (node.type === "parameter_list") return true
  for (let i = 0; i < node.childCount; i++) {
    if (hasParamList(node.child(i))) return true
  }
  return false
}

function makeSym(name: string, kind: SymbolKind, file: string, node: any): Symbol {
  const lines = node.text.split("\n")
  let sig = lines[0]!.trim()
  if (kind === "struct" || kind === "enum" || kind === "typedef") {
    sig = lines.slice(0, 2).join("\n").trim()
  }
  return {
    name, kind, file,
    startLine: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    startByte: node.startIndex,
    endByte: node.endIndex,
    signature: sig,
  }
}

function buildFieldType(typeText: string, declaratorText: string, fieldName: string): string {
  const remainder = declaratorText.replace(fieldName, "").replace(/\s+/g, " ").trim()
  if (!remainder) return typeText.trim()
  return `${typeText.trim()} ${remainder}`.trim()
}

function isDeclaratorNode(node: any): boolean {
  return !!node && (
    node.type.includes("declarator") ||
    node.type === "identifier" ||
    node.type === "field_identifier"
  )
}

function extractFieldsFromBody(body: any): StructField[] {
  const fields: StructField[] = []
  for (let i = 0; i < body.childCount; i++) {
    const child = body.child(i)
    if (!child || child.type !== "field_declaration") continue
    const typeNode = child.childForFieldName("type")
    if (!typeNode) continue
    for (let j = 0; j < child.childCount; j++) {
      const decl = child.child(j)
      if (!isDeclaratorNode(decl)) continue
      const fieldNames = collectDeclaratorNames(decl)
      for (const fieldName of fieldNames) {
        fields.push({
          name: fieldName,
          type: buildFieldType(typeNode.text, decl.text, fieldName),
          offsetLine: child.startPosition.row + 1,
        })
      }
    }
  }
  return fields
}

// ── File Parsing ───────────────────────────────────────────────────────────

interface ParseResult {
  symbols: Symbol[]
  calls: CallEdge[]
  includes: IncludeEntry[]
  structFields: Record<string, StructField[]>
}

function parseFile(source: string, relFile: string): ParseResult {
  if (!C || !parser || !Q_FN) return { symbols: [], calls: [], includes: [], structFields: {} }
  const tree = parser.parse(source)
  const root = tree.rootNode
  const syms: Symbol[] = []
  const structFields: Record<string, StructField[]> = {}

  for (const m of Q_FN.matches(root)) {
    const node = m.captures[0]!.node
    const decl = node.childForFieldName("declarator")
    const name = findIdentifier(decl)
    if (name) syms.push(makeSym(name, "function", relFile, node))
  }

  for (const m of Q_STRUCT!.matches(root)) {
    const node = m.captures[0]!.node
    const name = m.captures[1]!.node.text
    syms.push(makeSym(name, "struct", relFile, node))
  }

  for (const m of Q_ENUM!.matches(root)) {
    const node = m.captures[0]!.node
    const name = m.captures[1]!.node.text
    syms.push(makeSym(name, "enum", relFile, node))
  }

  for (const m of Q_TYPEDEF!.matches(root)) {
    const node = m.captures[0]!.node
    const name = m.captures[1]!.node.text
    syms.push(makeSym(name, "typedef", relFile, node))
  }

  for (const m of Q_TYPEDEF_ENUM!.matches(root)) {
    const enumNode = m.captures[1]!.node
    const name = m.captures[2]!.node.text
    syms.push(makeSym(name, "enum", relFile, enumNode))
  }

  for (const m of Q_TYPEDEF_STRUCT!.matches(root)) {
    const structNode = m.captures[1]!.node
    const name = m.captures[2]!.node.text
    if (!syms.some(s => s.kind === "struct" && s.name === name)) {
      syms.push(makeSym(name, "struct", relFile, structNode))
    }
  }

  for (const q of [Q_MACRO_OBJ!, Q_MACRO_FN!]) {
    for (const m of q.matches(root)) {
      const node = m.captures[0]!.node
      const name = m.captures[1]!.node.text
      syms.push(makeSym(name, "macro", relFile, node))
    }
  }

  for (let i = 0; i < root.childCount; i++) {
    const child = root.child(i)
    if (!child || child.type !== "declaration") continue
    const seenGlobals = new Set<string>()
    for (let j = 0; j < child.childCount; j++) {
      const decl = child.child(j)
      if (!isDeclaratorNode(decl)) continue
      if (hasParamList(decl)) continue
      for (const name of collectDeclaratorNames(decl)) {
        if (seenGlobals.has(name)) continue
        seenGlobals.add(name)
        syms.push(makeSym(name, "global", relFile, child))
      }
    }
  }

  for (const m of Q_STRUCT_NAMED!.matches(root)) {
    const name = m.captures[1]!.node.text
    structFields[name] = extractFieldsFromBody(m.captures[2]!.node)
  }

  for (const m of Q_STRUCT_ANON!.matches(root)) {
    const name = m.captures[2]!.node.text
    structFields[name] = extractFieldsFromBody(m.captures[1]!.node)
  }

  const calls: CallEdge[] = []
  const seen = new Set<string>()
  for (const m of Q_CALL!.matches(root)) {
    const callNode = m.captures[0]!.node
    const funcNode = m.captures[1]!.node
    const callee = funcNode.type === "identifier" ? funcNode.text : null
    if (!callee) continue

    const row = callNode.startPosition.row
    let callerName: string | null = null
    let bestDepth = -1
    for (const s of syms) {
      if (s.kind !== "function") continue
      if (s.startLine <= row + 1 && s.endLine >= row + 1) {
        if (s.startLine > bestDepth) { bestDepth = s.startLine; callerName = s.name }
      }
    }
    if (!callerName) continue

    const key = `${callerName}:${callee}:${row}`
    if (seen.has(key)) continue
    seen.add(key)
    calls.push({ caller: callerName, callee, file: relFile, line: row + 1 })
  }

  const includes: IncludeEntry[] = []
  for (const m of Q_INCLUDE!.matches(root)) {
    const pathNode = m.captures[1]!.node
    const isSystem = pathNode.type === "system_lib_string"
    let p = pathNode.text
    if (isSystem) p = p.replace(/^</, "").replace(/>$/, "")
    else p = p.replace(/^"/, "").replace(/"$/, "")
    includes.push({ file: relFile, path: p, isSystem })
  }

  return { symbols: syms, calls, includes, structFields }
}

// ── Name Index ─────────────────────────────────────────────────────────────

function buildNameIndex(index: ProjectIndex): Record<string, Symbol[]> {
  const idx: Record<string, Symbol[]> = Object.create(null) as Record<string, Symbol[]>
  for (const info of Object.values(index.files)) {
    for (const s of info.symbols) {
      const arr = idx[s.name]
      if (arr) { arr.push(s) }
      else { idx[s.name] = [s] }
    }
  }
  return idx
}

function updateNameIndex(index: ProjectIndex, relFile: string): void {
  const ni = index.nameIndex as Record<string, Symbol[]>
  for (const name of Object.keys(ni)) {
    const arr = ni[name]
    if (arr) {
      ni[name] = arr.filter(s => s.file !== relFile)
      if (ni[name]!.length === 0) delete ni[name]
    }
  }
  const info = index.files[relFile]
  if (!info) return
  for (const s of info.symbols) {
    const arr = ni[s.name]
    if (arr) { arr.push(s) }
    else { ni[s.name] = [s] }
  }
}

// ── Indexer ────────────────────────────────────────────────────────────────

interface CIndexer {
  index: ProjectIndex
  root: string
  updateFile(relPath: string, event?: "add" | "change" | "unlink"): void
}

async function createIndexer(root: string, log: Logger): Promise<CIndexer> {
  const emptyIndex: ProjectIndex = { version: 1, projectRoot: root, files: {}, nameIndex: {} }
  const noopIndexer: CIndexer = { index: emptyIndex, root, updateFile: () => {} }

  const files = collectCurrentFiles(root)
  if (files.length === 0) {
    await log.info("no C files found, skipping", { root })
    return noopIndexer
  }

  await ensureInit()

  const cached = loadCache(root)
  const index: ProjectIndex = cached ?? { version: 1, projectRoot: root, files: {}, nameIndex: {} }

  function doParseFile(relPath: string): FileInfo | null {
    const fullPath = path.join(root, relPath)
    try {
      const stat = fs.statSync(fullPath)
      const source = fs.readFileSync(fullPath, "utf-8")
      const result = parseFile(source, relPath)
      const info: FileInfo = {
        mtime: stat.mtimeMs,
        symbols: result.symbols,
        calls: result.calls,
        includes: result.includes,
        structFields: result.structFields,
      }
      index.files[relPath] = info
      return info
    } catch {
      return null
    }
  }

  function doUpdateFile(relPath: string, event: "add" | "change" | "unlink" = "change"): void {
    if (!relPath.endsWith(".c") && !relPath.endsWith(".h")) return
    delete index.files[relPath]
    if (event !== "unlink") doParseFile(relPath)
    updateNameIndex(index, relPath)
    saveCache(root, index)
  }

  function doReindex(currentFiles: { rel: string; abs: string; mtime: number }[]): void {
    index.files = {}
    for (const file of currentFiles) {
      doParseFile(file.rel)
    }
    index.nameIndex = buildNameIndex(index)
    const symCount = Object.values(index.files).reduce((n, f) => n + f.symbols.length, 0)
    void log.info("indexed project", { symbols: symCount, files: Object.keys(index.files).length, root })
    if (Object.keys(index.files).length <= MAX_FILES) saveCache(root, index)
  }

  if (cached && isCacheFresh(cached, files)) {
    const symCount = Object.values(index.files).reduce((n, f) => n + f.symbols.length, 0)
    const fileCount = Object.keys(index.files).length
    await log.info("loaded fresh cache", { symbols: symCount, files: fileCount, root })
  } else {
    doReindex(files)
  }

  return { index, root, updateFile: doUpdateFile }
}

// ── Query Functions ────────────────────────────────────────────────────────

function listSymbols(index: ProjectIndex, kind?: string, file?: string): Symbol[] {
  let results: Symbol[] = []
  if (file) {
    const info = index.files[file]
    if (info) results = [...info.symbols]
  } else {
    for (const info of Object.values(index.files)) {
      results.push(...info.symbols)
    }
  }
  if (kind && kind !== "all") {
    results = results.filter(s => s.kind === kind)
  }
  return results.sort((a, b) => compareSymbols(a, b) || a.name.localeCompare(b.name))
}

function lookup(index: ProjectIndex, name: string): Symbol[] {
  return [...(index.nameIndex[name] ?? [])].sort(compareSymbols)
}

function search(index: ProjectIndex, query: string): Symbol[] {
  if (!query) return []
  const q = query.toLowerCase()
  const results: Symbol[] = []
  for (const info of Object.values(index.files)) {
    for (const s of info.symbols) {
      if (s.name.toLowerCase().includes(q)) results.push(s)
    }
  }
  return results.sort((a, b) => {
    const aStarts = a.name.toLowerCase().startsWith(q) ? 0 : 1
    const bStarts = b.name.toLowerCase().startsWith(q) ? 0 : 1
    return aStarts - bStarts || compareSymbols(a, b) || a.name.localeCompare(b.name)
  })
}

function implementation(index: ProjectIndex, name: string, root: string, file?: string): { source: string; symbol: Symbol } | null {
  if (!name) return null
  const matches = lookup(index, name)
  if (matches.length === 0) return null
  let sym: Symbol | undefined = matches.length === 1 ? matches[0] : bestSymbolMatch(matches, "function")
  if (file) sym = matches.find(s => s.file === file) ?? sym
  if (!sym) return null

  const fullPath = path.join(root, sym.file)
  try {
    const content = fs.readFileSync(fullPath, "utf-8")
    const source = content.substring(sym.startByte, sym.endByte)
    return { source, symbol: sym }
  } catch {
    return null
  }
}

function getStructFields(index: ProjectIndex, name: string): StructField[] | null {
  if (!name) return null
  let structName = name
  if (name.startsWith("struct ")) structName = name.substring(7).trim()

  for (const info of Object.values(index.files)) {
    if (info.structFields && info.structFields[structName]) {
      return info.structFields[structName]
    }
  }
  return null
}

function callers(index: ProjectIndex, name: string, file?: string): CallEdge[] {
  if (!name) return []
  const results: CallEdge[] = []
  for (const [relFile, info] of Object.entries(index.files)) {
    if (file && relFile !== file) continue
    for (const c of info.calls) {
      if (c.callee === name) results.push(c)
    }
  }
  return results.sort(compareCallEdges)
}

function callees(index: ProjectIndex, name: string): CallEdge[] {
  if (!name) return []
  const results: CallEdge[] = []
  for (const info of Object.values(index.files)) {
    for (const c of info.calls) {
      if (c.caller === name) results.push(c)
    }
  }
  return results.sort((a, b) => compareCallEdges(a, b) || a.callee.localeCompare(b.callee))
}

function callchain(index: ProjectIndex, name: string, maxDepth = 5): {
  directCallers: CallEdge[]
  directCallees: CallEdge[]
  transitiveCallers: string[]
  transitiveCallees: string[]
} {
  // Verify function exists in index before building chain
  const exists = lookup(index, name).length > 0 ||
    Object.values(index.files).some(info => info.calls.some(c => c.caller === name || c.callee === name))
  if (!exists) {
    return { directCallers: [], directCallees: [], transitiveCallers: [], transitiveCallees: [] }
  }

  const callerSeen = new Set<string>()
  const calleeSeen = new Set<string>()
  const transitiveCallers: string[] = []
  const transitiveCallees: string[] = []

  function walkCallees(fn: string, depth: number) {
    if (depth > maxDepth || calleeSeen.has(fn)) return
    calleeSeen.add(fn)
    transitiveCallees.push(fn)
    const edges = callees(index, fn)
    for (const e of edges) walkCallees(e.callee, depth + 1)
  }

  function walkCallers(fn: string, depth: number) {
    if (depth > maxDepth || callerSeen.has(fn)) return
    callerSeen.add(fn)
    transitiveCallers.push(fn)
    const edges = callers(index, fn)
    for (const e of edges) walkCallers(e.caller, depth + 1)
  }

  walkCallers(name, 0)
  walkCallees(name, 0)

  const directCallers = callers(index, name)
  const directCallees = callees(index, name)

  return { directCallers, directCallees, transitiveCallers, transitiveCallees }
}

function includes(index: ProjectIndex, file: string): IncludeEntry[] {
  const info = index.files[file]
  if (!info) return []
  return info.includes
}

function projectOverview(index: ProjectIndex): string {
  const files = Object.keys(index.files)
  const cFiles = files.filter(f => f.endsWith(".c"))
  const hFiles = files.filter(f => f.endsWith(".h"))
  const allSyms = Object.values(index.files).flatMap(f => f.symbols)
  const srcFiles = files.filter((file) => fileScope(file) === "src")
  const vendorFiles = files.filter((file) => fileScope(file) === "vendor")
  const otherFiles = files.length - srcFiles.length - vendorFiles.length
  const byKind = new Map<string, number>()
  for (const s of allSyms) {
    byKind.set(s.kind, (byKind.get(s.kind) ?? 0) + 1)
  }

  const mains = allSyms.filter(s => s.name === "main" && s.kind === "function")
  const preferredMains = mains.filter((symbol) => fileScope(symbol.file) === "src")
  const shownMains = preferredMains.length > 0 ? preferredMains : mains

  const lines: string[] = []
  lines.push(`Project: ${index.projectRoot.split("/").pop()}`)
  lines.push(`Files: ${files.length} total (${cFiles.length} .c, ${hFiles.length} .h)`)
  lines.push(`Layout: ${srcFiles.length} src/, ${vendorFiles.length} vendor/, ${otherFiles} other`)
  lines.push(`Symbols: ${allSyms.length} total`)
  for (const [kind, count] of [...byKind.entries()].sort((a, b) => b[1] - a[1])) {
    lines.push(`  ${kind}: ${count}`)
  }
  if (shownMains.length > 0) {
    lines.push(`Entry points: ${shownMains.map(m => `${m.file}:${m.startLine}`).join(", ")}`)
  }
  if (preferredMains.length > 0 && mains.length > preferredMains.length) {
    lines.push(`Vendor entry points indexed: ${mains.length - preferredMains.length}`)
  }
  return lines.join("\n")
}

function readFileContent(index: ProjectIndex, root: string, file: string): string | null {
  const resolved = resolveProjectFile(root, file)
  if (!resolved || !resolved.rel.endsWith(".c") && !resolved.rel.endsWith(".h")) return null
  if (!index.files[resolved.rel] && !fs.existsSync(resolved.abs)) return null
  try {
    return fs.readFileSync(resolved.abs, "utf-8")
  } catch {
    return null
  }
}

function createLogger(client: unknown): Logger {
  async function log(level: "info" | "warn" | "error", message: string, extra?: Record<string, unknown>) {
    try {
      await (client as any).app.log({
        body: {
          service: "cindex",
          level,
          message,
          extra,
        },
      })
      return
    } catch {
      // Fall back to console logging if structured logging is unavailable.
    }

    const line = `[cindex] ${message}`
    if (level === "error") console.error(line, extra)
    else if (level === "warn") console.warn(line, extra)
    else console.log(line, extra)
  }

  return {
    info: (message, extra) => log("info", message, extra),
    warn: (message, extra) => log("warn", message, extra),
    error: (message, extra) => log("error", message, extra),
  }
}

// ── Output Formatters ──────────────────────────────────────────────────────

function symBrief(s: Symbol): string {
  return `  ${s.kind.padEnd(8)} ${s.file}:${s.startLine}  ${s.signature}`
}

function symDetail(s: Symbol): string {
  return `${s.kind} ${s.name}\n  file: ${s.file}:${s.startLine}-${s.endLine}\n  signature: ${s.signature}`
}

function formatSymbols(syms: Symbol[], verbose = false): string {
  if (syms.length === 0) return "No symbols found."
  if (verbose) return syms.map(symDetail).join("\n\n")
  const byKind = new Map<string, Symbol[]>()
  for (const s of syms) {
    let list = byKind.get(s.kind)
    if (!list) { list = []; byKind.set(s.kind, list) }
    list.push(s)
  }
  const lines: string[] = []
  for (const [kind, list] of byKind) {
    lines.push(`${kind}s (${list.length}):`)
    lines.push(...list.map(symBrief))
  }
  return lines.join("\n")
}

function summarizeScopes(symbols: Symbol[]): string | null {
  const srcCount = symbols.filter((symbol) => fileScope(symbol.file) === "src").length
  const vendorCount = symbols.filter((symbol) => fileScope(symbol.file) === "vendor").length
  const otherCount = symbols.length - srcCount - vendorCount
  const parts: string[] = []
  if (srcCount > 0) parts.push(`${srcCount} in src/`)
  if (vendorCount > 0) parts.push(`${vendorCount} in vendor/`)
  if (otherCount > 0) parts.push(`${otherCount} elsewhere`)
  return parts.length > 0 ? `Matches: ${parts.join(", ")}` : null
}

function formatCallEdge(e: CallEdge): string {
  return `  ${e.file}:${e.line}  ${e.caller}() -> ${e.callee}()`
}

function findReferences(root: string, index: ProjectIndex, name: string, file?: string): { file: string; line: number; text: string }[] {
  if (!name) return []
  const results: { file: string; line: number; text: string }[] = []
  const files = file ? [file] : Object.keys(index.files)
  
  // Escape regex special characters and build word boundary pattern
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const pattern = `\\b${escaped}\\b`
  const regex = new RegExp(pattern)
  
  for (const relFile of files) {
    const fullPath = path.join(root, relFile)
    try {
      const content = fs.readFileSync(fullPath, "utf-8")
      const lines = content.split("\n")
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!
        if (regex.test(line)) {
          results.push({
            file: relFile,
            line: i + 1,
            text: line.trim(),
          })
        }
      }
    } catch { /* skip */ }
  }
  
  return results.sort(compareReferences)
}

function formatReference(ref: { file: string; line: number; text: string }): string {
  return `  ${ref.file}:${ref.line}  ${ref.text}`
}

// ── Plugin ─────────────────────────────────────────────────────────────────

export const CIndexPlugin: Plugin = async ({ directory, worktree, client }) => {
  const root = worktree || directory
  let indexer: CIndexer | null = null
  const log = createLogger(client)

  try {
    indexer = await createIndexer(root, log)
  } catch (e) {
    await log.error("init failed", { error: String(e), root })
    return {}
  }

  const idx = indexer.index

  return {
    tool: {
      c_symbols: tool({
        description: "List C symbols (functions, structs, enums, typedefs, macros, globals) in the project. Filter by kind and/or file.",
        args: {
          kind: tool.schema.enum(["function", "struct", "enum", "typedef", "macro", "global", "all"]).optional().describe("Filter by symbol kind"),
          file: tool.schema.string().optional().describe("Relative file path to filter"),
        },
        execute: async (args) => {
          const syms = listSymbols(idx, args.kind, normalizeIndexedFile(root, args.file))
          return formatSymbols(syms)
        },
      }),

      c_lookup: tool({
        description: "Look up a C symbol by exact name. Returns signature, file, and line range.",
        args: {
          name: tool.schema.string().describe("Exact symbol name"),
        },
        execute: async (args) => {
          const syms = lookup(idx, args.name)
          if (syms.length === 0) return `Symbol '${args.name}' not found.`
          const scopeSummary = summarizeScopes(syms)
          const details = formatSymbols(syms, true)
          return scopeSummary ? `${scopeSummary}\n\n${details}` : details
        },
      }),

      c_search: tool({
        description: "Search C symbols by substring. Prefix matches are ranked first.",
        args: {
          query: tool.schema.string().describe("Search query (case-insensitive substring)"),
        },
        execute: async (args) => {
          const syms = search(idx, args.query)
          if (syms.length === 0) return `No symbols matching '${args.query}'.`
          const scopeSummary = summarizeScopes(syms)
          const details = formatSymbols(syms)
          return scopeSummary ? `${scopeSummary}\n\n${details}` : details
        },
      }),

      c_impl: tool({
        description: "Get the full source code of a C symbol definition (function body, struct/enum definition, etc.).",
        args: {
          name: tool.schema.string().describe("Symbol name"),
          file: tool.schema.string().optional().describe("Disambiguate if symbol exists in multiple files"),
        },
        execute: async (args) => {
          const result = implementation(idx, args.name, root, normalizeIndexedFile(root, args.file))
          if (!result) return `Symbol '${args.name}' not found.`
          return `${result.symbol.kind} '${result.symbol.name}' at ${result.symbol.file}:${result.symbol.startLine}\n\n${result.source}`
        },
      }),

      c_struct: tool({
        description: "Get the fields of a C struct with their types. Works for named structs and typedef'd structs.",
        args: {
          name: tool.schema.string().describe("Struct name (with or without 'struct ' prefix)"),
        },
        execute: async (args) => {
          const fields = getStructFields(idx, args.name)
          if (!fields) return `Struct '${args.name}' not found in index.`
          if (fields.length === 0) return `Struct '${args.name}' has no indexed fields.`
          const lines = fields.map(f => `  ${f.type.padEnd(30)} ${f.name}`)
          return `${args.name} (${fields.length} fields):\n${lines.join("\n")}`
        },
      }),

      c_callers: tool({
        description: "Find all call sites of a C function across the project.",
        args: {
          name: tool.schema.string().describe("Function name"),
          file: tool.schema.string().optional().describe("Restrict search to a file"),
        },
        execute: async (args) => {
          const edges = callers(idx, args.name, normalizeIndexedFile(root, args.file))
          if (edges.length === 0) return `No callers found for '${args.name}'.`
          return `Callers of '${args.name}' (${edges.length}):\n${edges.map(formatCallEdge).join("\n")}`
        },
      }),

      c_callees: tool({
        description: "Find all functions called by a given function.",
        args: {
          name: tool.schema.string().describe("Function name"),
        },
        execute: async (args) => {
          const edges = callees(idx, args.name)
          if (edges.length === 0) return `No callees found for '${args.name}' or function not found.`
          return `Callees of '${args.name}' (${edges.length}):\n${edges.map(formatCallEdge).join("\n")}`
        },
      }),

      c_callchain: tool({
        description: "Get the transitive call chain of a C function (who calls it and what it calls, recursively).",
        args: {
          name: tool.schema.string().describe("Function name"),
          max_depth: tool.schema.number().optional().describe("Max recursion depth (default: 5)"),
        },
        execute: async (args) => {
          const chain = callchain(idx, args.name, args.max_depth ?? 5)
          if (chain.transitiveCallees.length === 0 && chain.transitiveCallers.length === 0) {
            return `Function '${args.name}' not found in index.`
          }
          const lines: string[] = []
          lines.push(`Call chain for '${args.name}':`)
          lines.push("")
          lines.push(`Transitive callers (${chain.transitiveCallers.length}):`)
          lines.push(...chain.transitiveCallers.map((fn, i) => `  ${i + 1}. ${fn}`))
          lines.push("")
          lines.push(`Transitive callees (${chain.transitiveCallees.length}):`)
          lines.push(...chain.transitiveCallees.map((fn, i) => `  ${i + 1}. ${fn}`))
          if (chain.directCallers.length > 0) {
            lines.push("")
            lines.push(`Direct callers (${chain.directCallers.length}):`)
            lines.push(...chain.directCallers.map(formatCallEdge))
          }
          if (chain.directCallees.length > 0) {
            lines.push("")
            lines.push(`Direct callees (${chain.directCallees.length}):`)
            lines.push(...chain.directCallees.map(formatCallEdge))
          }
          return lines.join("\n")
        },
      }),

      c_includes: tool({
        description: "List #include directives for a C file.",
        args: {
          file: tool.schema.string().describe("Relative file path"),
        },
        execute: async (args) => {
          const file = normalizeIndexedFile(root, args.file)
          const incs = file ? includes(idx, file) : []
          if (incs.length === 0) {
            return file && file in idx.files
              ? `No includes found in ${file}.`
              : `File '${args.file}' not in index.`
          }
          const lines = incs.map(i => `  ${i.isSystem ? "<system>" : "\"local\""}  ${i.path}`)
          return `Includes in ${file}:\n${lines.join("\n")}`
        },
      }),

      c_overview: tool({
        description: "Get a high-level overview of the C project: file counts, symbol statistics, entry points.",
        args: {},
        execute: async () => {
          return projectOverview(idx)
        },
      }),

      c_file: tool({
        description: "Read the full content of a C source or header file in the project.",
        args: {
          file: tool.schema.string().describe("Relative file path"),
        },
        execute: async (args) => {
          let content = readFileContent(idx, root, args.file)
          if (!content) {
            return `File '${args.file}' not found in project.`
          }
          return content
        },
      }),

      c_references: tool({
        description: "Find all references to a C symbol (functions, variables, types, macros) across the project. Uses word-boundary matching for exact symbol matches.",
        args: {
          name: tool.schema.string().describe("Symbol name to find references for"),
          file: tool.schema.string().optional().describe("Restrict search to a file"),
          max_results: tool.schema.number().optional().describe("Max references to return (default: 100)"),
        },
        execute: async (args) => {
          const maxResults = args.max_results ?? 100
          const file = normalizeIndexedFile(root, args.file)
          if (args.file && !file) {
            return `File '${args.file}' is outside the project root.`
          }
          const refs = findReferences(root, idx, args.name, file)
          if (refs.length === 0) return `No references found for '${args.name}'.`
          const truncated = refs.length > maxResults
          const shown = refs.slice(0, maxResults)
          const note = truncated ? `\n... and ${refs.length - maxResults} more (use max_results to see all)` : ""
          return `References to '${args.name}' (${refs.length}):${note}\n${shown.map(formatReference).join("\n")}`
        },
      }),
    },

    event: async ({ event }) => {
      if (!indexer) return
      if (event.type === "file.watcher.updated" || event.type === "file.edited") {
        const props = (event as any).properties
        if (!props?.file) return
        const resolved = normalizeIndexedFile(root, props.file)
        if (resolved && (resolved.endsWith(".c") || resolved.endsWith(".h"))) {
          indexer.updateFile(resolved, props.event)
        }
      }
    },
  }
}
