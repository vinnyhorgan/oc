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
  isDefinition: boolean
  isInternal: boolean
  isTypedefAnon?: boolean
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

interface ReferenceEntry {
  name: string
  file: string
  line: number
  text: string
}

interface FileInfo {
  mtime: number
  symbols: Symbol[]
  calls: CallEdge[]
  includes: IncludeEntry[]
  references: ReferenceEntry[]
  structFields: Record<string, StructField[]>
}

interface ProjectIndex {
  version: number
  projectRoot: string
  files: Record<string, FileInfo>
  nameIndex: Record<string, Symbol[]>
  scan: {
    hitMaxDepth: boolean
    hitMaxFiles: boolean
  }
}

type FileScope = "src" | "vendor" | "other"
type ScopeFilter = "src" | "local" | "vendor" | "all"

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

function collectFiles(root: string): { files: string[]; hitMaxDepth: boolean; hitMaxFiles: boolean } {
  const files: string[] = []
  let hitMaxDepth = false
  let hitMaxFiles = false

  function walk(dir: string, depth: number, relDir: string) {
    if (depth > MAX_DEPTH) {
      hitMaxDepth = true
      return
    }
    if (files.length >= MAX_FILES) {
      hitMaxFiles = true
      return
    }
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (files.length >= MAX_FILES) {
        hitMaxFiles = true
        return
      }
      if (isIgnored(entry.name, relDir)) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full, depth + 1, path.join(relDir, entry.name))
      else if (entry.isFile() && (entry.name.endsWith(".c") || entry.name.endsWith(".h"))) {
        files.push(full)
      }
    }
  }
  walk(root, 0, "")
  return {
    files: files.sort((a, b) => compareFileRelevance(path.relative(root, a), path.relative(root, b))),
    hitMaxDepth,
    hitMaxFiles,
  }
}

function fileScope(file: string): FileScope {
  const normalized = file.split(path.sep).join("/")
  if (normalized === "src" || normalized.startsWith("src/")) return "src"
  if (normalized === "vendor" || normalized.startsWith("vendor/")) return "vendor"
  return "other"
}

function scopeMatches(file: string, scope: ScopeFilter): boolean {
  if (scope === "all") return true
  const fs = fileScope(file)
  if (scope === "src") return fs === "src"
  if (scope === "vendor") return fs === "vendor"
  return fs !== "vendor"
}

function defaultScope(index: ProjectIndex): ScopeFilter {
  return Object.keys(index.files).some(f => fileScope(f) === "vendor") ? "local" : "all"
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
  const aDefinition = a.isDefinition ? 0 : 1
  const bDefinition = b.isDefinition ? 0 : 1
  const aInternal = a.isInternal ? 1 : 0
  const bInternal = b.isInternal ? 1 : 0
  return symbolRelevanceScore(a) - symbolRelevanceScore(b)
    || aDefinition - bDefinition
    || aInternal - bInternal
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
    if (idx.version !== 4) return null
    if (idx.projectRoot !== root) return null
    idx.scan ??= { hitMaxDepth: false, hitMaxFiles: false }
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

function validateIndexedFile(root: string, input?: string): { file?: string; error?: string } {
  if (!input) return {}
  const file = normalizeIndexedFile(root, input)
  if (!file) return { error: `File '${input}' is outside the project root.` }
  return { file }
}

function collectCurrentFiles(root: string): { rel: string; abs: string; mtime: number }[] {
  return collectFiles(root).files.map((abs) => {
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
let Q_REFERENCE: Query | null = null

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
  Q_REFERENCE = new Query(C, "[(identifier) (type_identifier) (field_identifier)] @ref")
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

function hasStorageClass(node: any, value: string): boolean {
  if (!node) return false
  if (node.type === "storage_class_specifier" && node.text === value) return true
  for (let i = 0; i < node.childCount; i++) {
    if (hasStorageClass(node.child(i), value)) return true
  }
  return false
}

function hasNodeKind(node: any, kind: string): boolean {
  if (!node) return false
  if (node.type === kind) return true
  for (let i = 0; i < node.childCount; i++) {
    if (hasNodeKind(node.child(i), kind)) return true
  }
  return false
}

function hasDefinitionBody(node: any, kind: "struct" | "enum"): boolean {
  const bodyKind = kind === "struct" ? "field_declaration_list" : "enumerator_list"
  return hasNodeKind(node, bodyKind)
}

function symbolKey(symbol: Pick<Symbol, "name" | "file" | "isInternal">): string {
  return symbol.isInternal ? `${symbol.file}::${symbol.name}` : symbol.name
}

function functionKeyMatches(key: string, name: string, file?: string): boolean {
  if (key === name) return true
  const suffix = `::${name}`
  if (!key.endsWith(suffix)) return false
  if (!file) return true
  return key === `${file}${suffix}`
}

function functionSelectorMatches(key: string, selector: string, file?: string): boolean {
  if (selector.includes("::")) return key === selector
  return functionKeyMatches(key, selector, file)
}

function displayFunctionKey(key: string): string {
  const separator = key.lastIndexOf("::")
  if (separator === -1) return `${key}()`
  const file = key.slice(0, separator)
  const name = key.slice(separator + 2)
  return `${name}() [${file}]`
}

function makeSym(name: string, kind: SymbolKind, file: string, node: any, isDefinition = true, isInternal = false): Symbol {
  const lines = node.text.split("\n")
  let sig = lines[0]!.trim()
  if (kind === "struct" || kind === "enum" || kind === "typedef") {
    sig = lines.slice(0, 2).join("\n").trim()
  }
  return {
    name, kind, isDefinition, isInternal, file,
    startLine: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    startByte: node.startIndex,
    endByte: node.endIndex,
    signature: sig,
  }
}

function collectPreprocessorReferences(
  source: string,
  relFile: string,
  seenRefs: Set<string>,
  existingRefs: ReferenceEntry[],
): ReferenceEntry[] {
  const directiveKeywords = new Set([
    "define", "undef", "if", "ifdef", "ifndef", "elif", "elifdef", "elifndef",
    "else", "endif", "include", "include_next", "pragma", "error", "warning", "line",
  ])
  const refs: ReferenceEntry[] = []
  const lines = source.split("\n")
  const seenLines = new Set(existingRefs.map((ref) => `${ref.name}:${ref.line}:${ref.text}`))

  for (let index = 0; index < lines.length; index++) {
    const text = lines[index] ?? ""
    const trimmed = text.trim()
    if (!trimmed.startsWith("#")) continue

    for (const match of trimmed.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) {
      const name = match[0]
      if (!name || directiveKeywords.has(name)) continue
      const lineKey = `${name}:${index + 1}:${trimmed}`
      if (seenLines.has(lineKey)) continue
      const key = `${name}:${index + 1}:pp:${match.index ?? 0}`
      if (seenRefs.has(key)) continue
      seenRefs.add(key)
      seenLines.add(lineKey)
      refs.push({ name, file: relFile, line: index + 1, text: trimmed })
    }
  }

  return refs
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
  references: ReferenceEntry[]
  structFields: Record<string, StructField[]>
}

function parseFile(source: string, relFile: string): ParseResult {
  if (!C || !parser || !Q_FN) return { symbols: [], calls: [], includes: [], references: [], structFields: {} }
  const tree = parser.parse(source)
  const root = tree.rootNode
  const syms: Symbol[] = []
  const structFields: Record<string, StructField[]> = {}
  const lines = source.split("\n")

  for (const m of Q_FN.matches(root)) {
    const node = m.captures[0]!.node
    const decl = node.childForFieldName("declarator")
    const name = findIdentifier(decl)
    if (name) syms.push(makeSym(name, "function", relFile, node, true, hasStorageClass(node, "static")))
  }

  for (const m of Q_STRUCT!.matches(root)) {
    const node = m.captures[0]!.node
    const name = m.captures[1]!.node.text
    syms.push(makeSym(name, "struct", relFile, node, hasDefinitionBody(node, "struct")))
  }

  for (const m of Q_ENUM!.matches(root)) {
    const node = m.captures[0]!.node
    const name = m.captures[1]!.node.text
    syms.push(makeSym(name, "enum", relFile, node, hasDefinitionBody(node, "enum")))
  }

  for (const m of Q_TYPEDEF!.matches(root)) {
    const node = m.captures[0]!.node
    const name = m.captures[1]!.node.text
    syms.push(makeSym(name, "typedef", relFile, node))
  }

  for (const m of Q_TYPEDEF_ENUM!.matches(root)) {
    const enumNode = m.captures[1]!.node
    const name = m.captures[2]!.node.text
    syms.push(makeSym(name, "enum", relFile, enumNode, hasDefinitionBody(enumNode, "enum")))
  }

  for (const m of Q_TYPEDEF_STRUCT!.matches(root)) {
    const structNode = m.captures[1]!.node
    const name = m.captures[2]!.node.text
    if (!syms.some(s => s.kind === "struct" && s.name === name)) {
      const sym = makeSym(name, "struct", relFile, structNode)
      sym.isTypedefAnon = true
      syms.push(sym)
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
      if (hasParamList(decl)) {
        const name = findIdentifier(decl)
        if (name) syms.push(makeSym(name, "function", relFile, child, false, hasStorageClass(child, "static")))
        continue
      }
      for (const name of collectDeclaratorNames(decl)) {
        if (seenGlobals.has(name)) continue
        seenGlobals.add(name)
        syms.push(makeSym(
          name,
          "global",
          relFile,
          child,
          !hasStorageClass(child, "extern"),
          hasStorageClass(child, "static"),
        ))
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
  const functions = syms.filter((symbol) => symbol.kind === "function")
  for (const m of Q_CALL!.matches(root)) {
    const callNode = m.captures[0]!.node
    const funcNode = m.captures[1]!.node
    const callee = funcNode.type === "identifier" ? funcNode.text : null
    if (!callee) continue

    const row = callNode.startPosition.row
    let callerName: string | null = null
    let callerSymbol: Symbol | null = null
    let bestDepth = -1
    for (const s of functions) {
      if (s.kind !== "function") continue
      if (s.startLine <= row + 1 && s.endLine >= row + 1) {
        if (s.startLine > bestDepth) {
          bestDepth = s.startLine
          callerName = s.name
          callerSymbol = s
        }
      }
    }
    if (!callerName || !callerSymbol) continue

    const localInternal = functions.find((symbol) =>
      symbol.name === callee &&
      symbol.file === relFile &&
      symbol.isInternal,
    )
    const calleeKey = localInternal ? symbolKey(localInternal) : callee
    const callerKey = symbolKey(callerSymbol)

    const key = `${callerKey}:${calleeKey}:${row}`
    if (seen.has(key)) continue
    seen.add(key)
    calls.push({ caller: callerKey, callee: calleeKey, file: relFile, line: row + 1 })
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

  const references: ReferenceEntry[] = []
  const seenRefs = new Set<string>()
  for (const m of Q_REFERENCE!.matches(root)) {
    const refNode = m.captures[0]!.node
    const name = refNode.text
    const line = refNode.startPosition.row + 1
    const key = `${name}:${line}:${refNode.startIndex}`
    if (seenRefs.has(key)) continue
    seenRefs.add(key)
    references.push({
      name,
      file: relFile,
      line,
      text: lines[line - 1]?.trim() ?? "",
    })
  }
  references.push(...collectPreprocessorReferences(source, relFile, seenRefs, references))

  return { symbols: syms, calls, includes, references, structFields }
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
  const emptyIndex: ProjectIndex = {
    version: 4,
    projectRoot: root,
    files: {},
    nameIndex: {},
    scan: { hitMaxDepth: false, hitMaxFiles: false },
  }
  const noopIndexer: CIndexer = { index: emptyIndex, root, updateFile: () => {} }

  const collected = collectFiles(root)
  const files = collected.files.map((abs) => {
    const rel = path.relative(root, abs)
    const stat = fs.statSync(abs)
    return { rel, abs, mtime: stat.mtimeMs }
  })
  if (files.length === 0) {
    await log.info("no C files found, skipping", { root })
    return noopIndexer
  }

  await ensureInit()

  const cached = loadCache(root)
  const index: ProjectIndex = cached ?? {
    version: 4,
    projectRoot: root,
    files: {},
    nameIndex: {},
    scan: { hitMaxDepth: false, hitMaxFiles: false },
  }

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
          references: result.references,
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
    index.scan = {
      hitMaxDepth: collected.hitMaxDepth,
      hitMaxFiles: collected.hitMaxFiles,
    }
    for (const file of currentFiles) {
      doParseFile(file.rel)
    }
    index.nameIndex = buildNameIndex(index)
    const symCount = Object.values(index.files).reduce((n, f) => n + f.symbols.length, 0)
    void log.info("indexed project", {
      symbols: symCount,
      files: Object.keys(index.files).length,
      root,
      truncated: index.scan.hitMaxDepth || index.scan.hitMaxFiles,
      hitMaxDepth: index.scan.hitMaxDepth,
      hitMaxFiles: index.scan.hitMaxFiles,
    })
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

function listSymbols(index: ProjectIndex, kind?: string, file?: string, scope?: ScopeFilter, dir?: string, visibility?: string): Symbol[] {
  let results: Symbol[] = []
  const effectiveScope = scope ?? defaultScope(index)
  if (file) {
    const info = index.files[file]
    if (info) results = [...info.symbols]
  } else if (dir) {
    const prefix = dir.endsWith("/") ? dir : dir + "/"
    for (const [relFile, info] of Object.entries(index.files)) {
      if (relFile === dir || relFile.startsWith(prefix)) {
        if (!scopeMatches(relFile, effectiveScope)) continue
        results.push(...info.symbols)
      }
    }
  } else {
    for (const [relFile, info] of Object.entries(index.files)) {
      if (!scopeMatches(relFile, effectiveScope)) continue
      results.push(...info.symbols)
    }
  }
  if (kind && kind !== "all") {
    results = results.filter(s => s.kind === kind)
  }
  if (visibility === "static") {
    results = results.filter(s => s.isInternal)
  } else if (visibility === "exported") {
    results = results.filter(s => !s.isInternal)
  }
  return results.sort((a, b) => compareSymbols(a, b) || a.name.localeCompare(b.name))
}

function declarationsIn(index: ProjectIndex, file: string): Symbol[] {
  const info = index.files[file]
  if (!info) return []
  const localDefs = new Set(info.symbols.filter(s => s.isDefinition).map(s => s.name))
  const seen = new Set<string>()
  const results: Symbol[] = []
  for (const ref of info.references) {
    if (localDefs.has(ref.name) || seen.has(ref.name)) continue
    const defs = (index.nameIndex[ref.name] ?? []).filter(s => s.isDefinition)
    if (defs.length > 0) {
      seen.add(ref.name)
      results.push(bestSymbolMatch(defs) ?? defs[0]!)
    }
  }
  return results
}

function lookup(index: ProjectIndex, name: string, file?: string): Symbol[] {
  let syms = [...(index.nameIndex[name] ?? [])]
  if (file) syms = syms.filter(s => s.file === file)
  return syms.sort(compareSymbols)
}

function search(index: ProjectIndex, query: string, scope?: ScopeFilter, kind?: string, maxResults?: number): { results: Symbol[]; truncated: boolean } {
  if (!query) return { results: [], truncated: false }
  const effectiveScope = scope ?? defaultScope(index)
  const q = query.toLowerCase()
  const results: Symbol[] = []
  for (const [relFile, info] of Object.entries(index.files)) {
    if (!scopeMatches(relFile, effectiveScope)) continue
    for (const s of info.symbols) {
      if (kind && kind !== "all" && s.kind !== kind) continue
      if (s.name.toLowerCase().includes(q)) results.push(s)
    }
  }
  results.sort((a, b) => {
    const aStarts = a.name.toLowerCase().startsWith(q) ? 0 : 1
    const bStarts = b.name.toLowerCase().startsWith(q) ? 0 : 1
    return aStarts - bStarts || compareSymbols(a, b) || a.name.localeCompare(b.name)
  })
  const limit = maxResults ?? 0
  if (limit > 0 && results.length > limit) {
    return { results: results.slice(0, limit), truncated: true }
  }
  return { results, truncated: false }
}

function implementation(index: ProjectIndex, name: string, root: string, file?: string): { source: string; symbol: Symbol } | null {
  if (!name) return null
  const matches = lookup(index, name)
  if (matches.length === 0) return null
  const scoped = file ? matches.filter((symbol) => symbol.file === file) : matches
  const pool = scoped.length > 0 ? scoped : matches
  const sym = bestSymbolMatch(pool.filter((symbol) => symbol.isDefinition))
    ?? bestSymbolMatch(pool)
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

function findTypedefChain(index: ProjectIndex, name: string): { typedefSym: Symbol; underlyingTag: string; fields: StructField[] | null } | null {
  const cleanName = name.startsWith("struct ") ? name.substring(7).trim() : name
  const typedefs = (index.nameIndex[cleanName] ?? []).filter(s => s.kind === "typedef")
  if (typedefs.length === 0) return null
  const td = typedefs[0]!
  const m = td.signature.match(/typedef\s+struct\s+(\w+)/)
  const underlyingTag = m ? m[1]! : ""
  let fields: StructField[] | null = null
  if (underlyingTag) {
    fields = getStructFields(index, underlyingTag)
    if (!fields) fields = getStructFields(index, `struct ${underlyingTag}`)
  }
  return { typedefSym: td, underlyingTag, fields }
}

function callers(index: ProjectIndex, name: string, file?: string, targetFile?: string): CallEdge[] {
  if (!name) return []
  const results: CallEdge[] = []
  for (const [relFile, info] of Object.entries(index.files)) {
    if (file && relFile !== file) continue
    for (const c of info.calls) {
      if (functionSelectorMatches(c.callee, name, targetFile)) results.push(c)
    }
  }
  return results.sort(compareCallEdges)
}

function callees(index: ProjectIndex, name: string, file?: string): CallEdge[] {
  if (!name) return []
  const results: CallEdge[] = []
  for (const info of Object.values(index.files)) {
    for (const c of info.calls) {
      if (functionSelectorMatches(c.caller, name, file)) results.push(c)
    }
  }
  return results.sort((a, b) => compareCallEdges(a, b) || a.callee.localeCompare(b.callee))
}

function callchain(index: ProjectIndex, name: string, file: string | undefined, maxDepth = 5): {
  directCallers: CallEdge[]
  directCallees: CallEdge[]
  transitiveCallers: string[]
  transitiveCallees: string[]
} {
  // Verify function exists in index before building chain
  const exists = lookup(index, name).some((symbol) =>
    symbol.kind === "function" && (!file || symbol.file === file),
  ) ||
    Object.values(index.files).some((info) => info.calls.some((c) =>
      functionKeyMatches(c.caller, name, file) || functionKeyMatches(c.callee, name, file),
    ))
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
    const edges = depth === 0 ? callees(index, name, file) : callees(index, fn)
    for (const e of edges) walkCallees(e.callee, depth + 1)
  }

  function walkCallers(fn: string, depth: number) {
    if (depth > maxDepth || callerSeen.has(fn)) return
    callerSeen.add(fn)
    transitiveCallers.push(fn)
    const edges = depth === 0 ? callers(index, name, undefined, file) : callers(index, fn)
    for (const e of edges) walkCallers(e.caller, depth + 1)
  }

  walkCallers(file ? `${file}::${name}` : name, 0)
  walkCallees(file ? `${file}::${name}` : name, 0)

  const directCallers = callers(index, name, undefined, file)
  const directCallees = callees(index, name, file)

  return { directCallers, directCallees, transitiveCallers, transitiveCallees }
}

function callTree(index: ProjectIndex, name: string, file?: string, maxDepth = 4): string {
  const exists = lookup(index, name).some(s => s.kind === "function" && (!file || s.file === file))
    || Object.values(index.files).some(info => info.calls.some(c =>
      functionKeyMatches(c.caller, name, file) || functionKeyMatches(c.callee, name, file),
    ))
  if (!exists) return `Function '${name}' not found in index.`

  const lines: string[] = [name]
  const seen = new Set<string>()
  seen.add(name)

  function walk(fn: string, depth: number, inFile?: string) {
    if (depth >= maxDepth) return
    const edges = callees(index, fn, inFile)
    for (const e of edges) {
      if (seen.has(e.callee)) {
        lines.push("  ".repeat(depth + 1) + `${e.callee} (see above)`)
        continue
      }
      seen.add(e.callee)
      lines.push("  ".repeat(depth + 1) + `${e.callee}  [${e.file}:${e.line}]`)
      walk(e.callee, depth + 1)
    }
  }

  walk(name, 0, file)
  return lines.join("\n")
}

function includes(index: ProjectIndex, file: string): IncludeEntry[] {
  const info = index.files[file]
  if (!info) return []
  return info.includes
}

function includesInDir(index: ProjectIndex, dir: string): Map<string, IncludeEntry[]> {
  const prefix = dir.endsWith("/") ? dir : dir + "/"
  const result = new Map<string, IncludeEntry[]>()
  for (const [relFile, info] of Object.entries(index.files)) {
    if (relFile === dir || relFile.startsWith(prefix)) {
      if (info.includes.length > 0) result.set(relFile, info.includes)
    }
  }
  return result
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

  const mains = allSyms.filter(s => s.name === "main" && s.kind === "function" && s.isDefinition)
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
  if (index.scan.hitMaxDepth || index.scan.hitMaxFiles) {
    const reasons: string[] = []
    if (index.scan.hitMaxDepth) reasons.push(`max depth ${MAX_DEPTH}`)
    if (index.scan.hitMaxFiles) reasons.push(`max files ${MAX_FILES}`)
    lines.push(`Index coverage limited: traversal stopped at ${reasons.join(" and ")}`)
  }
  return lines.join("\n")
}

function readFileContent(index: ProjectIndex, root: string, file: string, offset?: number, limit?: number): string | null {
  const resolved = resolveProjectFile(root, file)
  if (!resolved || !resolved.rel.endsWith(".c") && !resolved.rel.endsWith(".h")) return null
  if (!index.files[resolved.rel] && !fs.existsSync(resolved.abs)) return null
  try {
    const full = fs.readFileSync(resolved.abs, "utf-8")
    const lines = full.split("\n")
    const start = Math.max(1, offset ?? 1) - 1
    const end = limit != null ? Math.min(start + limit, lines.length) : lines.length
    const slice = lines.slice(start, end).map((l, i) => `${start + i + 1}: ${l}`).join("\n")
    let warning = ""
    if (offset == null && limit == null && lines.length > 500) {
      warning = `[Warning: file has ${lines.length} lines. Showing first 500. Use offset/limit to read more.]\n\n`
      return warning + lines.slice(0, 500).map((l, i) => `${i + 1}: ${l}`).join("\n")
    }
    return slice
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
  const kindLabel = s.isDefinition ? s.kind : `${s.kind} decl`
  const prefix = s.isInternal ? "[static] " : ""
  const suffix = s.isTypedefAnon ? " (typedef'd)" : ""
  return `  ${prefix}${kindLabel.padEnd(8)} ${s.file}:${s.startLine}  ${s.signature}${suffix}`
}

function symDetail(s: Symbol): string {
  const suffix = s.isDefinition ? "" : " (declaration)"
  const vis = s.isInternal ? "\n  visibility: static" : ""
  const td = s.isTypedefAnon ? "\n  note: anonymous struct exposed via typedef" : ""
  return `${s.kind} ${s.name}${suffix}\n  file: ${s.file}:${s.startLine}-${s.endLine}\n  signature: ${s.signature}${vis}${td}`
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
  return `  ${e.file}:${e.line}  ${displayFunctionKey(e.caller)} -> ${displayFunctionKey(e.callee)}`
}

function findReferences(index: ProjectIndex, name: string, file?: string, scope?: ScopeFilter): { file: string; line: number; text: string }[] {
  if (!name) return []
  const effectiveScope = scope ?? defaultScope(index)
  const results: { file: string; line: number; text: string }[] = []
  const files = file ? [file] : Object.keys(index.files)

  for (const relFile of files) {
    if (!scopeMatches(relFile, effectiveScope)) continue
    const info = index.files[relFile]
    if (!info) continue
    for (const ref of info.references) {
      if (ref.name !== name) continue
      results.push({ file: ref.file, line: ref.line, text: ref.text })
    }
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
        description: "List C symbols (functions, structs, enums, typedefs, macros, globals) in the project. Filter by kind, file, scope, dir, and/or visibility. Use declarations_in to show symbols referenced in a header but defined elsewhere (API surface). Default scope is 'local' (excludes vendor/) when vendor files exist.",
        args: {
          kind: tool.schema.enum(["function", "struct", "enum", "typedef", "macro", "global", "all"]).optional().describe("Filter by symbol kind"),
          file: tool.schema.string().optional().describe("Relative file path to filter"),
          scope: tool.schema.enum(["src", "local", "vendor", "all"]).optional().describe("Filter by file scope: src (src/ only), local (non-vendor, default), vendor (vendor/ only), all"),
          dir: tool.schema.string().optional().describe("Directory prefix to filter files (e.g. 'src/core')"),
          visibility: tool.schema.enum(["static", "exported", "all"]).optional().describe("Filter by visibility: static (file-local only), exported (non-static), all"),
          declarations_in: tool.schema.string().optional().describe("Header file path: show symbols referenced in this header but defined elsewhere"),
        },
        execute: async (args) => {
          if (args.declarations_in) {
            const validated = validateIndexedFile(root, args.declarations_in)
            if (validated.error) return validated.error
            const file = validated.file ?? args.declarations_in
            let syms = declarationsIn(idx, file)
            if (args.kind && args.kind !== "all") syms = syms.filter(s => s.kind === args.kind)
            return formatSymbols(syms)
          }
          const validated = validateIndexedFile(root, args.file)
          if (validated.error) return validated.error
          const syms = listSymbols(idx, args.kind, validated.file, args.scope, args.dir, args.visibility)
          return formatSymbols(syms)
        },
      }),

      c_lookup: tool({
        description: "Look up a C symbol by exact name. Returns signature, file, and line range.",
        args: {
          name: tool.schema.string().describe("Exact symbol name"),
          file: tool.schema.string().optional().describe("Disambiguate if symbol exists in multiple files"),
        },
        execute: async (args) => {
          const validated = validateIndexedFile(root, args.file)
          if (validated.error) return validated.error
          const syms = lookup(idx, args.name, validated.file)
          if (syms.length === 0) return `Symbol '${args.name}' not found.`
          const scopeSummary = summarizeScopes(syms)
          const details = formatSymbols(syms, true)
          return scopeSummary ? `${scopeSummary}\n\n${details}` : details
        },
      }),

      c_search: tool({
        description: "Search C symbols by substring. Prefix matches are ranked first. Default scope is 'local' (excludes vendor/) when vendor files exist.",
        args: {
          query: tool.schema.string().describe("Search query (case-insensitive substring)"),
          scope: tool.schema.enum(["src", "local", "vendor", "all"]).optional().describe("Filter by file scope: src, local (default), vendor, all"),
          kind: tool.schema.enum(["function", "struct", "enum", "typedef", "macro", "global"]).optional().describe("Filter by symbol kind"),
          max_results: tool.schema.number().optional().describe("Max results to return (default: 100)"),
        },
        execute: async (args) => {
          const { results: syms, truncated } = search(idx, args.query, args.scope, args.kind, args.max_results ?? 100)
          if (syms.length === 0) return `No symbols matching '${args.query}'.`
          const scopeSummary = summarizeScopes(syms)
          const details = formatSymbols(syms)
          const note = truncated ? `\n... and more (use max_results to see all)` : ""
          return (scopeSummary ? `${scopeSummary}\n\n${details}` : details) + note
        },
      }),

      c_impl: tool({
        description: "Get the full source code of a C symbol definition (function body, struct/enum definition, etc.).",
        args: {
          name: tool.schema.string().describe("Symbol name"),
          file: tool.schema.string().optional().describe("Disambiguate if symbol exists in multiple files"),
        },
        execute: async (args) => {
          const validated = validateIndexedFile(root, args.file)
          if (validated.error) return validated.error
          const result = implementation(idx, args.name, root, validated.file)
          if (!result) return `Symbol '${args.name}' not found.`
          return `${result.symbol.kind} '${result.symbol.name}' at ${result.symbol.file}:${result.symbol.startLine}\n\n${result.source}`
        },
      }),

      c_struct: tool({
        description: "Get the fields of a C struct with their types. Works for named structs and typedef'd structs. Resolves typedef chains for opaque types.",
        args: {
          name: tool.schema.string().describe("Struct name (with or without 'struct ' prefix)"),
        },
        execute: async (args) => {
          const fields = getStructFields(idx, args.name)
          if (fields && fields.length > 0) {
            const lines = fields.map(f => `  ${f.type.padEnd(30)} ${f.name}`)
            return `${args.name} (${fields.length} fields):\n${lines.join("\n")}`
          }
          if (fields && fields.length === 0) return `Struct '${args.name}' has no indexed fields.`
          const chain = findTypedefChain(idx, args.name)
          if (chain) {
            if (chain.fields && chain.fields.length > 0) {
              const lines = chain.fields.map(f => `  ${f.type.padEnd(30)} ${f.name}`)
              const header = chain.underlyingTag !== args.name
                ? `${args.name} -> struct ${chain.underlyingTag} (via typedef)\n`
                : `${args.name}\n`
              return `${header}(${chain.fields.length} fields):\n${lines.join("\n")}`
            }
            return `opaque type: ${chain.typedefSym.signature}\n  No visible struct fields (forward-declared or defined in a .c file).\n  Typedef at ${chain.typedefSym.file}:${chain.typedefSym.startLine}`
          }
          return `Struct '${args.name}' not found in index.`
        },
      }),

      c_callers: tool({
        description: "Find all indexed call sites of a C function across the project. Tracks direct identifier calls only.",
        args: {
          name: tool.schema.string().describe("Function name"),
          file: tool.schema.string().optional().describe("Restrict callers to a file and disambiguate static functions by file"),
        },
        execute: async (args) => {
          const validated = validateIndexedFile(root, args.file)
          if (validated.error) return validated.error
          const edges = callers(idx, args.name, validated.file, validated.file)
          if (edges.length === 0) return `No callers found for '${args.name}'.`
          return `Callers of '${args.name}' (${edges.length}):\n${edges.map(formatCallEdge).join("\n")}`
        },
      }),

      c_callees: tool({
        description: "Find all indexed direct-identifier callees of a given C function.",
        args: {
          name: tool.schema.string().describe("Function name"),
          file: tool.schema.string().optional().describe("Disambiguate static functions by file"),
        },
        execute: async (args) => {
          const validated = validateIndexedFile(root, args.file)
          if (validated.error) return validated.error
          const edges = callees(idx, args.name, validated.file)
          if (edges.length === 0) return `No callees found for '${args.name}' or function not found.`
          return `Callees of '${args.name}' (${edges.length}):\n${edges.map(formatCallEdge).join("\n")}`
        },
      }),

      c_callchain: tool({
        description: "Get the transitive indexed call chain of a C function using direct identifier call edges. Default max_depth is 5.",
        args: {
          name: tool.schema.string().describe("Function name"),
          file: tool.schema.string().optional().describe("Disambiguate static functions by file"),
          max_depth: tool.schema.number().optional().describe("Max recursion depth (default: 5)"),
        },
        execute: async (args) => {
          const validated = validateIndexedFile(root, args.file)
          if (validated.error) return validated.error
          const chain = callchain(idx, args.name, validated.file, args.max_depth ?? 5)
          if (chain.transitiveCallees.length === 0 && chain.transitiveCallers.length === 0) {
            return `Function '${args.name}' not found in index.`
          }
          const lines: string[] = []
          lines.push(`Call chain for '${args.name}':`)
          lines.push("")
          lines.push(`Transitive callers (${chain.transitiveCallers.length}):`)
          lines.push(...chain.transitiveCallers.map((fn, i) => `  ${i + 1}. ${displayFunctionKey(fn)}`))
          lines.push("")
          lines.push(`Transitive callees (${chain.transitiveCallees.length}):`)
          lines.push(...chain.transitiveCallees.map((fn, i) => `  ${i + 1}. ${displayFunctionKey(fn)}`))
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

      c_call_tree: tool({
        description: "Show an indented BFS call tree starting from a function. Default max_depth is 4.",
        args: {
          name: tool.schema.string().describe("Function name"),
          file: tool.schema.string().optional().describe("Disambiguate static functions by file"),
          max_depth: tool.schema.number().optional().describe("Max recursion depth (default: 4)"),
        },
        execute: async (args) => {
          const validated = validateIndexedFile(root, args.file)
          if (validated.error) return validated.error
          return callTree(idx, args.name, validated.file, args.max_depth ?? 4)
        },
      }),

      c_includes: tool({
        description: "List #include directives for a C file or all files in a directory.",
        args: {
          file: tool.schema.string().optional().describe("Relative file path"),
          dir: tool.schema.string().optional().describe("Directory prefix to list includes for all matching files"),
        },
        execute: async (args) => {
          if (args.dir) {
            const map = includesInDir(idx, args.dir)
            if (map.size === 0) return `No indexed files found under '${args.dir}'.`
            const parts: string[] = []
            for (const [file, incs] of map) {
              const lines = incs.map(i => `  ${i.isSystem ? "<system>" : "\"local\""}  ${i.path}`)
              parts.push(`Includes in ${file}:\n${lines.join("\n")}`)
            }
            return parts.join("\n\n")
          }
          if (!args.file) return `Provide either 'file' or 'dir' argument.`
          const validated = validateIndexedFile(root, args.file)
          if (validated.error) return validated.error
          const file = validated.file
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
        description: "Read the full content of a C source or header file in the project. Files over 500 lines are capped unless limit is specified.",
        args: {
          file: tool.schema.string().describe("Relative file path"),
          offset: tool.schema.number().optional().describe("Starting line number (1-indexed, default: 1)"),
          limit: tool.schema.number().optional().describe("Max number of lines to return"),
        },
        execute: async (args) => {
          const validated = validateIndexedFile(root, args.file)
          if (validated.error) return validated.error
          let content = readFileContent(idx, root, args.file, args.offset, args.limit)
          if (!content) {
            return `File '${args.file}' not found in project.`
          }
          return content
        },
      }),

      c_references: tool({
        description: "Find all indexed references to a C symbol (functions, variables, types, macros) across the project, including preprocessor directive uses. Default scope is 'local' (excludes vendor/) when vendor files exist.",
        args: {
          name: tool.schema.string().describe("Symbol name to find references for"),
          file: tool.schema.string().optional().describe("Restrict search to a file"),
          max_results: tool.schema.number().optional().describe("Max references to return (default: 100)"),
          scope: tool.schema.enum(["src", "local", "vendor", "all"]).optional().describe("Filter by file scope: src, local (default), vendor, all"),
        },
        execute: async (args) => {
          const maxResults = args.max_results ?? 100
          const validated = validateIndexedFile(root, args.file)
          if (validated.error) return validated.error
          const refs = findReferences(idx, args.name, validated.file, args.scope)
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
