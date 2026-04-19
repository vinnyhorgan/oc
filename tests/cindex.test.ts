import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import { CIndexPlugin } from "../plugins/cindex"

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

type PluginHooks = Awaited<ReturnType<typeof CIndexPlugin>>

const testRoots: string[] = []
let cacheRoot: string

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
  return CIndexPlugin({
    directory: root,
    worktree: root,
    project: {} as any,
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
  const tool = hooks.tool?.[toolName]
  if (!tool) throw new Error(`Tool '${String(toolName)}' not found`)
  return tool.execute(args as never, createToolContext(root) as never)
}

function emitFileEvent(hooks: PluginHooks, type: "file.watcher.updated" | "file.edited", file: string, event?: "add" | "change" | "unlink") {
  return hooks.event?.({
    event: {
      type,
      properties: {
        file,
        event,
      },
    } as any,
  })
}

beforeEach(() => {
  cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cindex-cache-"))
  process.env.XDG_CACHE_HOME = cacheRoot
})

afterEach(() => {
  delete process.env.XDG_CACHE_HOME
  for (const root of testRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true })
  }
  fs.rmSync(cacheRoot, { recursive: true, force: true })
})

describe("cindex plugin", () => {
  test("indexes nested C files and reports overview", async () => {
    const root = createRoot("cindex-nested")
    writeProject(root, {
      "src/deep/main.c": [
        "#include <stdio.h>",
        "struct Foo { int x; };",
        "static int helper(int n) { return n + 1; }",
        "int main(void) { return helper(1); }",
        "",
      ].join("\n"),
    })

    const hooks = await createPlugin(root)
    const overview = await runTool(hooks, root, "c_overview", {})

    expect(overview).toContain("Files: 1 total")
    expect(overview).toContain("Entry points: src/deep/main.c:4")
    expect(overview).toContain("function: 2")
    expect(overview).toContain("struct: 1")
  })

  test("refreshes stale cache when project changes between startups", async () => {
    const root = createRoot("cindex-cache-refresh")
    writeProject(root, {
      "a.c": "int alpha(void) { return 1; }\n",
    })

    let hooks = await createPlugin(root)
    expect(await runTool(hooks, root, "c_lookup", { name: "alpha" })).toContain("function alpha")

    writeProject(root, {
      "b.c": "int beta(void) { return 2; }\n",
    })

    hooks = await createPlugin(root)
    const lookup = await runTool(hooks, root, "c_lookup", { name: "beta" })
    expect(lookup).toContain("function beta")
  })

  test("persists watcher updates back into cache", async () => {
    const root = createRoot("cindex-cache-persist")
    writeProject(root, {
      "a.c": "int alpha(void) { return 1; }\n",
    })

    const hooks = await createPlugin(root)
    const added = path.join(root, "b.c")
    fs.writeFileSync(added, "int beta(void) { return 2; }\n")
    await emitFileEvent(hooks, "file.watcher.updated", added, "add")

    const restarted = await createPlugin(root)
    expect(await runTool(restarted, root, "c_lookup", { name: "beta" })).toContain("function beta")

    fs.unlinkSync(added)
    await emitFileEvent(hooks, "file.watcher.updated", added, "unlink")

    const afterUnlink = await createPlugin(root)
    expect(await runTool(afterUnlink, root, "c_lookup", { name: "beta" })).toContain("not found")
  })

  test("indexes multi declarator globals", async () => {
    const root = createRoot("cindex-globals")
    writeProject(root, {
      "globals.h": [
        "extern int a, b;",
        "int c = 0, d = 1;",
        "int solo;",
        "",
      ].join("\n"),
    })

    const hooks = await createPlugin(root)

    for (const name of ["a", "b", "c", "d", "solo"]) {
      const lookup = await runTool(hooks, root, "c_lookup", { name })
      expect(lookup).toContain(`global ${name}`)
    }
  })

  test("extracts struct fields with pointers arrays and function pointers", async () => {
    const root = createRoot("cindex-structs")
    writeProject(root, {
      "model.c": "typedef struct { int x; const char *name; int values[8]; int (*cb)(int); } Foo;\n",
    })

    const hooks = await createPlugin(root)
    const fields = await runTool(hooks, root, "c_struct", { name: "Foo" })

    expect(fields).toContain("int                            x")
    expect(fields).toContain("char *                         name")
    expect(fields).toContain("int [8]                        values")
    expect(fields).toContain("int (*)(int)                   cb")
  })

  test("returns implementation source and includes", async () => {
    const root = createRoot("cindex-impl")
    writeProject(root, {
      "main.c": [
        "#include <stdio.h>",
        "#include \"local.h\"",
        "static int helper(int n) {",
        "  return n + 1;",
        "}",
        "",
      ].join("\n"),
      "local.h": "#define LOCAL 1\n",
    })

    const hooks = await createPlugin(root)
    const impl = await runTool(hooks, root, "c_impl", { name: "helper" })
    const includes = await runTool(hooks, root, "c_includes", { file: "main.c" })

    expect(impl).toContain("static int helper(int n) {")
    expect(impl).toContain("return n + 1;")
    expect(includes).toContain("<system>  stdio.h")
    expect(includes).toContain('"local"  local.h')
  })

  test("supports symbol listing and include lookup with normalized file paths", async () => {
    const root = createRoot("cindex-file-filters")
    writeProject(root, {
      "src/main.c": [
        "#include <stdio.h>",
        "#include \"local.h\"",
        "int main(void) { return 0; }",
        "",
      ].join("\n"),
      "src/local.h": "#define LOCAL 1\n",
    })

    const hooks = await createPlugin(root)
    const symbols = await runTool(hooks, root, "c_symbols", { kind: "function", file: "./src/main.c" })
    const includes = await runTool(hooks, root, "c_includes", { file: "./src/main.c" })

    expect(symbols).toContain("functions (1):")
    expect(symbols).toContain("src/main.c:3")
    expect(includes).toContain("Includes in src/main.c:")
    expect(includes).toContain("stdio.h")
    expect(includes).toContain("local.h")
  })

  test("search ranks prefix matches first", async () => {
    const root = createRoot("cindex-search")
    writeProject(root, {
      "search.c": [
        "int map_value(void) { return 1; }",
        "int bitmap_value(void) { return 2; }",
        "int mapper(void) { return 3; }",
        "",
      ].join("\n"),
    })

    const hooks = await createPlugin(root)
    const output = await runTool(hooks, root, "c_search", { query: "map" })
    const mapIndex = output.indexOf("map_value")
    const mapperIndex = output.indexOf("mapper")
    const bitmapIndex = output.indexOf("bitmap_value")

    expect(mapIndex).toBeGreaterThan(-1)
    expect(mapperIndex).toBeGreaterThan(-1)
    expect(bitmapIndex).toBeGreaterThan(-1)
    expect(mapIndex).toBeLessThan(bitmapIndex)
    expect(mapperIndex).toBeLessThan(bitmapIndex)
  })

  test("reports transitive callers and callees in callchain", async () => {
    const root = createRoot("cindex-callchain")
    writeProject(root, {
      "main.c": [
        "static int leaf(void) { return 1; }",
        "static int mid(void) { return leaf(); }",
        "static int top(void) { return mid(); }",
        "int main(void) { return top(); }",
        "",
      ].join("\n"),
    })

    const hooks = await createPlugin(root)
    const output = await runTool(hooks, root, "c_callchain", { name: "mid", max_depth: 5 })

    expect(output).toContain("Transitive callers (3):")
    expect(output).toContain("1. mid")
    expect(output).toContain("2. top")
    expect(output).toContain("3. main")
    expect(output).toContain("Transitive callees (2):")
    expect(output).toContain("1. mid")
    expect(output).toContain("2. leaf")
    expect(output).toContain("Direct callers (1):")
    expect(output).toContain("Direct callees (1):")
  })

  test("supports caller filtering by file", async () => {
    const root = createRoot("cindex-callers")
    writeProject(root, {
      "src/a.c": [
        "int target(void) { return 1; }",
        "int from_a(void) { return target(); }",
        "",
      ].join("\n"),
      "src/b.c": [
        "int target(void);",
        "int from_b(void) { return target(); }",
        "",
      ].join("\n"),
    })

    const hooks = await createPlugin(root)
    const all = await runTool(hooks, root, "c_callers", { name: "target" })
    const filtered = await runTool(hooks, root, "c_callers", { name: "target", file: "./src/b.c" })

    expect(all).toContain("from_a() -> target()")
    expect(all).toContain("from_b() -> target()")
    expect(filtered).not.toContain("from_a() -> target()")
    expect(filtered).toContain("from_b() -> target()")
  })

  test("rejects file paths outside the project root", async () => {
    const root = createRoot("cindex-paths")
    writeProject(root, {
      "main.c": "int main(void) { return 0; }\n",
    })

    const hooks = await createPlugin(root)
    const fileOutput = await runTool(hooks, root, "c_file", { file: "../etc/passwd" })
    const refOutput = await runTool(hooks, root, "c_references", { name: "main", file: "../etc/passwd" })

    expect(fileOutput).toBe("File '../etc/passwd' not found in project.")
    expect(refOutput).toBe("File '../etc/passwd' is outside the project root.")
  })

  test("skips vendored example and test directories while indexing vendor code", async () => {
    const root = createRoot("cindex-vendor-noise")
    writeProject(root, {
      "src/main.c": "int main(void) { return helper(); }\nint helper(void) { return 1; }\n",
      "vendor/lib/core.c": "int lib_core(void) { return 1; }\n",
      "vendor/lib/examples/example.c": "int example_main(void) { return 0; }\n",
      "vendor/lib/tests/test.c": "int test_main(void) { return 0; }\n",
    })

    const hooks = await createPlugin(root)
    const overview = await runTool(hooks, root, "c_overview", {})
    const libCore = await runTool(hooks, root, "c_lookup", { name: "lib_core" })
    const example = await runTool(hooks, root, "c_lookup", { name: "example_main" })
    const testMain = await runTool(hooks, root, "c_lookup", { name: "test_main" })

    expect(overview).toContain("Files: 2 total")
    expect(libCore).toContain("function lib_core")
    expect(example).toContain("not found")
    expect(testMain).toContain("not found")
  })

  test("prefers src matches over vendor matches in lookup and implementation", async () => {
    const root = createRoot("cindex-src-priority")
    writeProject(root, {
      "src/main.c": "int helper(void) { return 1; }\n",
      "vendor/lib/helper.c": "int helper(void) { return 2; }\n",
    })

    const hooks = await createPlugin(root)
    const lookup = await runTool(hooks, root, "c_lookup", { name: "helper" })
    const impl = await runTool(hooks, root, "c_impl", { name: "helper" })

    expect(lookup).toContain("Matches: 1 in src/, 1 in vendor/")
    expect(lookup.indexOf("file: src/main.c:1-1")).toBeLessThan(lookup.indexOf("file: vendor/lib/helper.c:1-1"))
    expect(impl).toContain("src/main.c:1")
    expect(impl).toContain("return 1;")
  })

  test("overview prefers src entry points and reports repo layout", async () => {
    const root = createRoot("cindex-overview-layout")
    writeProject(root, {
      "src/main.c": "int main(void) { return 0; }\n",
      "vendor/lib/core.c": "int lib_core(void) { return 1; }\n",
      "vendor/tool/main.c": "int main(void) { return 2; }\n",
    })

    const hooks = await createPlugin(root)
    const overview = await runTool(hooks, root, "c_overview", {})

    expect(overview).toContain("Layout: 1 src/, 2 vendor/, 0 other")
    expect(overview).toContain("Entry points: src/main.c:1")
    expect(overview).toContain("Vendor entry points indexed: 1")
  })

  test("search surfaces src symbols before vendor symbols", async () => {
    const root = createRoot("cindex-search-priority")
    writeProject(root, {
      "src/app.c": "int kri_draw(void) { return 1; }\n",
      "vendor/lib/kri_draw.c": "int kri_draw_vendor(void) { return 2; }\n",
      "vendor/lib/kri_only.c": "int kri_extra(void) { return 3; }\n",
    })

    const hooks = await createPlugin(root)
    const output = await runTool(hooks, root, "c_search", { query: "kri" })

    expect(output).toContain("Matches: 1 in src/, 2 in vendor/")
    expect(output.indexOf("src/app.c:1")).toBeLessThan(output.indexOf("vendor/lib/kri_draw.c:1"))
  })

  test("reads indexed files and finds exact-word references", async () => {
    const root = createRoot("cindex-refs")
    writeProject(root, {
      "main.c": [
        "int helper(void) { return 1; }",
        "int main(void) { return helper(); }",
        "int helper_extra(void) { return 0; }",
        "",
      ].join("\n"),
    })

    const hooks = await createPlugin(root)
    const file = await runTool(hooks, root, "c_file", { file: "main.c" })
    const refs = await runTool(hooks, root, "c_references", { name: "helper" })

    expect(file).toContain("int main(void) { return helper(); }")
    expect(refs).toContain("References to 'helper' (2):")
    expect(refs).toContain("main.c:1")
    expect(refs).toContain("main.c:2")
    expect(refs).not.toContain("helper_extra")
  })

  test("truncates reference output when max_results is set", async () => {
    const root = createRoot("cindex-ref-limit")
    writeProject(root, {
      "refs.c": [
        "int helper(void) { return 1; }",
        "int a(void) { return helper(); }",
        "int b(void) { return helper(); }",
        "int c(void) { return helper(); }",
        "",
      ].join("\n"),
    })

    const hooks = await createPlugin(root)
    const refs = await runTool(hooks, root, "c_references", { name: "helper", max_results: 2 })

    expect(refs).toContain("References to 'helper' (4):")
    expect(refs).toContain("... and 2 more")
  })

  test("updates indexed content on file.edited events", async () => {
    const root = createRoot("cindex-edited-event")
    writeProject(root, {
      "main.c": "int alpha(void) { return 1; }\n",
    })

    const hooks = await createPlugin(root)
    fs.writeFileSync(path.join(root, "main.c"), "int gamma(void) { return 3; }\n")
    await emitFileEvent(hooks, "file.edited", path.join(root, "main.c"))

    const restarted = await createPlugin(root)
    expect(await runTool(restarted, root, "c_lookup", { name: "alpha" })).toContain("not found")
    expect(await runTool(restarted, root, "c_lookup", { name: "gamma" })).toContain("function gamma")
  })
})
