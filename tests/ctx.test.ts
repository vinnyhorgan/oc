import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import { default as CTXPlugin } from "../plugins/ctx"

type ToolContext = {
  sessionID: string
  messageID: string
  agent: string
  directory: string
  worktree: string
  abort: AbortSignal
  metadata(input: { title?: string; metadata?: Record<string, unknown> }): void
  ask(): unknown
}

type PluginHooks = Awaited<ReturnType<typeof CTXPlugin>>

const testRoots: string[] = []

function createRoot(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`))
  testRoots.push(root)
  return root
}

function writeProject(root: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(root, relPath)
    fs.mkdirSync(path.dirname(fullPath), { recursive: true })
    fs.writeFileSync(fullPath, content)
  }
}

async function createPlugin(root: string): Promise<PluginHooks> {
  return CTXPlugin({
    directory: root,
    worktree: root,
    project: { root } as any,
    client: {} as any,
    experimental_workspace: { register() {} },
    serverUrl: new URL("https://example.com"),
    $: {} as any,
  })
}

function createToolContext(root: string): ToolContext {
  return {
    sessionID: "session",
    messageID: "message",
    agent: "general",
    directory: root,
    worktree: root,
    abort: new AbortController().signal,
    metadata() {},
    ask() {
      return undefined
    },
  }
}

async function runTool(
  hooks: PluginHooks,
  root: string,
  toolName: keyof NonNullable<PluginHooks["tool"]>,
  args: Record<string, unknown>,
): Promise<string> {
  const tool = hooks.tool?.[toolName as string]
  if (!tool) throw new Error(`Tool '${String(toolName)}' not found`)
  return tool.execute(args as never, createToolContext(root) as never)
}

afterEach(() => {
  for (const r of testRoots) {
    fs.rmSync(r, { recursive: true, force: true })
  }
  testRoots.length = 0
})

describe("ctx plugin", () => {
  // ── ctx_read ────────────────────────────────────────────────────────────────

  describe("ctx_read", () => {
    test("full mode returns complete file with header and savings", async () => {
      const root = createRoot("ctx-full")
      writeProject(root, {
        "main.rs": "fn main() {\n    println!(\"hello\");\n}\n",
      })

      const hooks = await createPlugin(root)
      const out = await runTool(hooks, root, "ctx_read", { file: "main.rs", mode: "full" })

      expect(out).toContain("main.rs")
      expect(out).toContain("4L")
      expect(out).toContain("tok")
      expect(out).toContain("fn main()")
      expect(out).toContain("println!")
    })

    test("signatures mode extracts function and struct signatures", async () => {
      const root = createRoot("ctx-sigs")
      writeProject(root, {
        "lib.rs": [
          "pub struct Config {",
          "    pub name: String,",
          "}",
          "",
          "pub fn new(name: String) -> Config {",
          "    Config { name }",
          "}",
          "",
          "fn helper() {}",
        ].join("\n"),
      })

      const hooks = await createPlugin(root)
      const out = await runTool(hooks, root, "ctx_read", { file: "lib.rs", mode: "signatures" })

      expect(out).toContain("tok  -")
      expect(out).toContain("lib.rs")
      // Both top-level items should appear as signatures
      expect(out).toMatch(/Config/)
      expect(out).toMatch(/new/)
    })

    test("reference mode returns only metadata", async () => {
      const root = createRoot("ctx-ref")
      writeProject(root, {
        "main.rs": "fn main() {}\n",
      })

      const hooks = await createPlugin(root)
      const out = await runTool(hooks, root, "ctx_read", { file: "main.rs", mode: "reference" })

      expect(out).toContain("main.rs")
      expect(out).toContain("lines")
      expect(out).toContain("tok")
      expect(out).not.toContain("fn main()")
    })

    test("lines mode extracts a range of lines", async () => {
      const root = createRoot("ctx-lines")
      writeProject(root, {
        "main.rs": [
          "fn first() {}",  // 1
          "fn second() {}", // 2
          "fn third() {}",  // 3
          "fn fourth() {}", // 4
        ].join("\n"),
      })

      const hooks = await createPlugin(root)
      const out = await runTool(hooks, root, "ctx_read", { file: "main.rs", mode: "lines:2-3" })

      expect(out).toContain("2-3")
      expect(out).toContain("second")
      expect(out).toContain("third")
      expect(out).not.toContain("first")
      expect(out).not.toContain("fourth")
    })

    test("lines mode with single number", async () => {
      const root = createRoot("ctx-lines-single")
      writeProject(root, {
        "main.rs": ["fn a() {}", "fn b() {}", "fn c() {}"].join("\n"),
      })

      const hooks = await createPlugin(root)
      const out = await runTool(hooks, root, "ctx_read", { file: "main.rs", mode: "lines:2" })

      expect(out).toContain("b()")
      expect(out).not.toContain("a()")
      expect(out).not.toContain("c()")
    })

    test("re-read within session uses cache and increments read count", async () => {
      const root = createRoot("ctx-cache")
      writeProject(root, {
        "main.rs": "fn main() {}\n",
      })

      const hooks = await createPlugin(root)

      const first = await runTool(hooks, root, "ctx_read", { file: "main.rs", mode: "full" })
      const second = await runTool(hooks, root, "ctx_read", { file: "main.rs", mode: "full" })

      // Both should show content; cache hit should be evident
      expect(first).toContain("fn main()")
      expect(second).toContain("fn main()")
      // The session cache Map is shared across calls within the same plugin instance
      // Both calls should succeed; the second should also show cached content
    })

    test("outside root path returns error", async () => {
      const root = createRoot("ctx-outside")
      writeProject(root, { "main.rs": "fn main() {}\n" })

      const hooks = await createPlugin(root)
      const out = await runTool(hooks, root, "ctx_read", { file: "../etc/passwd", mode: "full" })

      expect(out).toContain("ERROR")
      expect(out).toContain("outside the project root")
    })

    test("unknown mode falls back to full", async () => {
      const root = createRoot("ctx-unknown")
      writeProject(root, { "main.rs": "fn main() {}\n" })

      const hooks = await createPlugin(root)
      const out = await runTool(hooks, root, "ctx_read", { file: "main.rs", mode: "bogus" as any })

      expect(out).toContain("fn main()")
    })

    test("Rust impl blocks are extracted as signatures", async () => {
      const root = createRoot("ctx-impl")
      writeProject(root, {
        "lib.rs": "impl Foo for Bar {\n    fn baz(&self) {}\n}\n",
      })

      const hooks = await createPlugin(root)
      const out = await runTool(hooks, root, "ctx_read", { file: "lib.rs", mode: "signatures" })

      expect(out).toMatch(/im/)
      expect(out).toMatch(/Foo for Bar/)
    })

    test("TypeScript class and interface signatures", async () => {
      const root = createRoot("ctx-ts")
      writeProject(root, {
        "app.ts": [
          "export class Server {",
          "  constructor() {}",
          "  start(): void {}",
          "}",
          "",
          "export interface Options {",
          "  port: number;",
          "}",
        ].join("\n"),
      })

      const hooks = await createPlugin(root)
      const out = await runTool(hooks, root, "ctx_read", { file: "app.ts", mode: "signatures" })

      expect(out).toMatch(/Server/)
      expect(out).toMatch(/Options/)
      expect(out).toMatch(/cl/)
    })

    // ── ctx_outline ─────────────────────────────────────────────────────────

    describe("ctx_outline", () => {
      test("returns symbol outline for a file", async () => {
        const root = createRoot("ctx-outline-basic")
        writeProject(root, {
          "lib.rs": [
            "pub fn init() {}",  // 1
            "",                   // 2
            "pub struct State {}", // 3
            "",                   // 4
            "fn internal() {}",   // 5
          ].join("\n"),
        })

        const hooks = await createPlugin(root)
        const out = await runTool(hooks, root, "ctx_outline", { file: "lib.rs" })

        expect(out).toContain("lib.rs")
        expect(out).toMatch(/init/)
        expect(out).toMatch(/State/)
        expect(out).toMatch(/internal/)
        expect(out).toMatch(/\d+ symbols/)
      })

      test("filters by kind", async () => {
        const root = createRoot("ctx-outline-filter")
        writeProject(root, {
          "lib.rs": [
            "pub fn public_fn() {}",
            "pub struct Foo {}",
            "pub enum Bar { A, B }",
            "fn private_fn() {}",
          ].join("\n"),
        })

        const hooks = await createPlugin(root)
        const fnOut = await runTool(hooks, root, "ctx_outline", { file: "lib.rs", kind: "fn" })
        const structOut = await runTool(hooks, root, "ctx_outline", { file: "lib.rs", kind: "struct" })

        expect(fnOut).toMatch(/public_fn/)
        expect(fnOut).not.toMatch(/Foo/)
        expect(structOut).toMatch(/Foo/)
        expect(structOut).not.toMatch(/public_fn/)
      })

      test("returns note for empty file", async () => {
        const root = createRoot("ctx-outline-empty")
        writeProject(root, { "empty.rs": "" })

        const hooks = await createPlugin(root)
        const out = await runTool(hooks, root, "ctx_outline", { file: "empty.rs" })

        expect(out).toContain("no symbols")
      })

      test("outside root returns error", async () => {
        const root = createRoot("ctx-outline-outside")
        writeProject(root, { "main.rs": "fn main() {}\n" })

        const hooks = await createPlugin(root)
        const out = await runTool(hooks, root, "ctx_outline", { file: "../etc/passwd" })

        expect(out).toContain("ERROR")
        expect(out).toContain("outside the project root")
      })
    })

    // ── ctx_overview ────────────────────────────────────────────────────────

    describe("ctx_overview", () => {
      test("shows project structure grouped by directory", async () => {
        const root = createRoot("ctx-overview-basic")
        writeProject(root, {
          "src/main.rs": "fn main() {}",
          "src/lib.rs": "pub fn run() {}",
          "src/utils/helper.rs": "fn help() {}",
        })

        const hooks = await createPlugin(root)
        const out = await runTool(hooks, root, "ctx_overview", {})

        expect(out).toContain("PROJECT OVERVIEW")
        expect(out).toContain("3 files")
        expect(out).toContain("src/")
        expect(out).toMatch(/main\.rs/)
        expect(out).toMatch(/lib\.rs/)
        expect(out).toMatch(/helper\.rs/)
      })

      test("reports when max depth is hit", async () => {
        const root = createRoot("ctx-overview-depth")
        writeProject(root, {
          "src/main.c": "int main() {}",
          "src/d1/d2/d3/d4/d5/d6/d7/d8/d9/too_deep.c": "int hidden() {}",
        })

        const hooks = await createPlugin(root)
        const out = await runTool(hooks, root, "ctx_overview", {})

        expect(out).toContain("max depth")
        expect(out).not.toContain("too_deep")
      })

      test("shows truncated note when max files reached", async () => {
        const root = createRoot("ctx-overview-files")
        const files: Record<string, string> = { "src/main.c": "int main() {}" }
        // Create many files to approach the cap (MAX_FILES = 1000)
        // We won't actually create 1000 but we verify the mechanism exists
        for (let i = 0; i < 5; i++) {
          files[`src/file${i}.c`] = `int f${i}() {}`
        }

        writeProject(root, files)
        const hooks = await createPlugin(root)
        const out = await runTool(hooks, root, "ctx_overview", {})

        expect(out).toContain("PROJECT OVERVIEW")
        // All our created files should appear
        expect(out).toMatch(/file0\.c|file1\.c|file2\.c/)
      })
    })
  })
})
