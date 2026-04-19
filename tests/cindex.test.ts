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

    expect(await runTool(hooks, root, "c_lookup", { name: "a" })).toContain("global a (declaration)")
    expect(await runTool(hooks, root, "c_lookup", { name: "c" })).not.toContain("global c (declaration)")
  })

  test("distinguishes forward declarations from real struct and enum definitions", async () => {
    const root = createRoot("cindex-forward-decls")
    writeProject(root, {
      "src/types.h": [
        "struct Foo;",
        "enum Mode;",
        "struct Foo { int value; };",
        "enum Mode { MODE_A = 1 };",
        "",
      ].join("\n"),
    })

    const hooks = await createPlugin(root)
    const foo = await runTool(hooks, root, "c_lookup", { name: "Foo" })
    const mode = await runTool(hooks, root, "c_lookup", { name: "Mode" })
    const fooImpl = await runTool(hooks, root, "c_impl", { name: "Foo" })
    const modeImpl = await runTool(hooks, root, "c_impl", { name: "Mode" })

    expect(foo).toContain("struct Foo\n  file: src/types.h:3-3")
    expect(foo).toContain("struct Foo (declaration)\n  file: src/types.h:1-1")
    expect(fooImpl).toContain("src/types.h:3")
    expect(fooImpl).toContain("struct Foo { int value; }")

    expect(mode).toContain("enum Mode\n  file: src/types.h:4-4")
    expect(mode).toContain("enum Mode (declaration)\n  file: src/types.h:2-2")
    expect(modeImpl).toContain("src/types.h:4")
    expect(modeImpl).toContain("enum Mode { MODE_A = 1 }")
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

  test("implementation prefers definitions over declarations", async () => {
    const root = createRoot("cindex-impl-definition")
    writeProject(root, {
      "src/api.h": "int helper(void);\n",
      "src/main.c": [
        "#include \"api.h\"",
        "int helper(void) {",
        "  return 7;",
        "}",
        "",
      ].join("\n"),
    })

    const hooks = await createPlugin(root)
    const impl = await runTool(hooks, root, "c_impl", { name: "helper" })
    const implFromHeader = await runTool(hooks, root, "c_impl", { name: "helper", file: "src/api.h" })

    expect(impl).toContain("src/main.c:2")
    expect(impl).toContain("return 7;")
    expect(implFromHeader).toContain("src/api.h:1")
    expect(implFromHeader).toContain("int helper(void);")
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

  test("disambiguates duplicate static function names across files in call tools", async () => {
    const root = createRoot("cindex-static-call-scope")
    writeProject(root, {
      "src/a.c": [
        "static int helper(void) { return 1; }",
        "int top_a(void) { return helper(); }",
        "",
      ].join("\n"),
      "src/b.c": [
        "static int helper(void) { return 2; }",
        "int top_b(void) { return helper(); }",
        "",
      ].join("\n"),
    })

    const hooks = await createPlugin(root)
    const calleesA = await runTool(hooks, root, "c_callees", { name: "top_a", file: "src/a.c" })
    const calleesB = await runTool(hooks, root, "c_callees", { name: "top_b", file: "src/b.c" })
    const chainA = await runTool(hooks, root, "c_callchain", { name: "top_a", file: "src/a.c" })

    expect(calleesA).toContain("top_a() -> helper() [src/a.c]")
    expect(calleesA).not.toContain("helper() [src/b.c]")
    expect(calleesB).toContain("top_b() -> helper() [src/b.c]")
    expect(chainA).toContain("1. top_a()")
    expect(chainA).toContain("2. helper() [src/a.c]")
    expect(chainA).not.toContain("helper() [src/b.c]")
  })

  test("callers disambiguates duplicate static callee names by file", async () => {
    const root = createRoot("cindex-static-callers")
    writeProject(root, {
      "src/a.c": [
        "static int helper(void) { return 1; }",
        "int top_a(void) { return helper(); }",
        "",
      ].join("\n"),
      "src/b.c": [
        "static int helper(void) { return 2; }",
        "int top_b(void) { return helper(); }",
        "",
      ].join("\n"),
    })

    const hooks = await createPlugin(root)
    const callersA = await runTool(hooks, root, "c_callers", { name: "helper", file: "src/a.c" })
    const callersB = await runTool(hooks, root, "c_callers", { name: "helper", file: "src/b.c" })

    expect(callersA).toContain("top_a() -> helper() [src/a.c]")
    expect(callersA).not.toContain("top_b() -> helper() [src/b.c]")
    expect(callersB).toContain("top_b() -> helper() [src/b.c]")
    expect(callersB).not.toContain("top_a() -> helper() [src/a.c]")
  })

  test("rejects file paths outside the project root", async () => {
    const root = createRoot("cindex-paths")
    writeProject(root, {
      "main.c": "int main(void) { return 0; }\n",
    })

    const hooks = await createPlugin(root)
    const fileOutput = await runTool(hooks, root, "c_file", { file: "../etc/passwd" })
    const symbolsOutput = await runTool(hooks, root, "c_symbols", { file: "../etc/passwd" })
    const implOutput = await runTool(hooks, root, "c_impl", { name: "main", file: "../etc/passwd" })
    const callersOutput = await runTool(hooks, root, "c_callers", { name: "main", file: "../etc/passwd" })
    const calleesOutput = await runTool(hooks, root, "c_callees", { name: "main", file: "../etc/passwd" })
    const callchainOutput = await runTool(hooks, root, "c_callchain", { name: "main", file: "../etc/passwd" })
    const includesOutput = await runTool(hooks, root, "c_includes", { file: "../etc/passwd" })
    const refOutput = await runTool(hooks, root, "c_references", { name: "main", file: "../etc/passwd" })

    expect(fileOutput).toBe("File '../etc/passwd' is outside the project root.")
    expect(symbolsOutput).toBe("File '../etc/passwd' is outside the project root.")
    expect(implOutput).toBe("File '../etc/passwd' is outside the project root.")
    expect(callersOutput).toBe("File '../etc/passwd' is outside the project root.")
    expect(calleesOutput).toBe("File '../etc/passwd' is outside the project root.")
    expect(callchainOutput).toBe("File '../etc/passwd' is outside the project root.")
    expect(includesOutput).toBe("File '../etc/passwd' is outside the project root.")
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

  test("indexes function declarations and prefers definitions over prototypes", async () => {
    const root = createRoot("cindex-function-decls")
    writeProject(root, {
      "src/api.h": "int helper(void);\nint only_declared(int x);\n",
      "src/main.c": "#include \"api.h\"\nint helper(void) { return 1; }\n",
    })

    const hooks = await createPlugin(root)
    const helper = await runTool(hooks, root, "c_lookup", { name: "helper" })
    const declared = await runTool(hooks, root, "c_lookup", { name: "only_declared" })
    const impl = await runTool(hooks, root, "c_impl", { name: "helper" })

    expect(helper).toContain("function helper\n  file: src/main.c:2-2")
    expect(helper).toContain("function helper (declaration)\n  file: src/api.h:1-1")
    expect(helper.indexOf("src/main.c:2-2")).toBeLessThan(helper.indexOf("src/api.h:1-1"))
    expect(declared).toContain("function only_declared (declaration)")
    expect(impl).toContain("src/main.c:2")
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
    const output = await runTool(hooks, root, "c_search", { query: "kri", scope: "all" })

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

  test("references ignore comments and strings and include real identifiers only", async () => {
    const root = createRoot("cindex-ast-refs")
    writeProject(root, {
      "main.c": [
        "int helper(void) { return 1; }",
        "int main(void) {",
        "  // helper should not count here",
        '  const char *s = "helper should not count here either";',
        "  return helper();",
        "}",
        "",
      ].join("\n"),
    })

    const hooks = await createPlugin(root)
    const refs = await runTool(hooks, root, "c_references", { name: "helper" })

    expect(refs).toContain("References to 'helper' (2):")
    expect(refs).toContain("main.c:1")
    expect(refs).toContain("main.c:5")
    expect(refs).not.toContain("main.c:3")
    expect(refs).not.toContain("main.c:4")
  })

  test("references include macro uses in preprocessor directives", async () => {
    const root = createRoot("cindex-macro-refs")
    writeProject(root, {
      "main.c": [
        "#define FEATURE_FLAG 1",
        "#ifdef FEATURE_FLAG",
        "int helper(void) { return FEATURE_FLAG; }",
        "#endif",
        "",
      ].join("\n"),
    })

    const hooks = await createPlugin(root)
    const refs = await runTool(hooks, root, "c_references", { name: "FEATURE_FLAG" })

    expect(refs).toContain("References to 'FEATURE_FLAG' (3):")
    expect(refs).toContain("main.c:1  #define FEATURE_FLAG 1")
    expect(refs).toContain("main.c:2  #ifdef FEATURE_FLAG")
    expect(refs).toContain("main.c:3  int helper(void) { return FEATURE_FLAG; }")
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

  test("callchain rejects non-function symbols", async () => {
    const root = createRoot("cindex-callchain-nonfunction")
    writeProject(root, {
      "main.c": [
        "int value = 1;",
        "int main(void) { return value; }",
        "",
      ].join("\n"),
    })

    const hooks = await createPlugin(root)
    const output = await runTool(hooks, root, "c_callchain", { name: "value" })

    expect(output).toBe("Function 'value' not found in index.")
  })

  test("overview reports when indexing is truncated by depth limits", async () => {
    const root = createRoot("cindex-depth-limit")
    const deepPath = path.join(
      "src",
      "d1",
      "d2",
      "d3",
      "d4",
      "d5",
      "d6",
      "d7",
      "d8",
      "d9",
      "too_deep.c",
    )

    writeProject(root, {
      "src/main.c": "int main(void) { return 0; }\n",
      [deepPath]: "int hidden(void) { return 1; }\n",
    })

    const hooks = await createPlugin(root)
    const overview = await runTool(hooks, root, "c_overview", {})
    const hidden = await runTool(hooks, root, "c_lookup", { name: "hidden" })

    expect(overview).toContain("Files: 1 total")
    expect(overview).toContain("Index coverage limited: traversal stopped at max depth 8")
    expect(hidden).toContain("not found")
  })

  test("scope filtering in c_symbols excludes vendor by default", async () => {
    const root = createRoot("cindex-scope-symbols")
    writeProject(root, {
      "src/app.c": "int app_fn(void) { return 1; }\n",
      "vendor/lib.c": "int vend_fn(void) { return 2; }\n",
    })

    const hooks = await createPlugin(root)

    const localResult = await runTool(hooks, root, "c_symbols", {})
    expect(localResult).toContain("app_fn")
    expect(localResult).not.toContain("vend_fn")

    const allResult = await runTool(hooks, root, "c_symbols", { scope: "all" })
    expect(allResult).toContain("app_fn")
    expect(allResult).toContain("vend_fn")

    const vendorResult = await runTool(hooks, root, "c_symbols", { scope: "vendor" })
    expect(vendorResult).not.toContain("app_fn")
    expect(vendorResult).toContain("vend_fn")

    const srcResult = await runTool(hooks, root, "c_symbols", { scope: "src" })
    expect(srcResult).toContain("app_fn")
    expect(srcResult).not.toContain("vend_fn")
  })

  test("scope filtering in c_search excludes vendor by default", async () => {
    const root = createRoot("cindex-scope-search")
    writeProject(root, {
      "src/app.c": "int draw(void) { return 1; }\n",
      "vendor/lib.c": "int draw_vendor(void) { return 2; }\n",
    })

    const hooks = await createPlugin(root)

    const localResult = await runTool(hooks, root, "c_search", { query: "draw" })
    expect(localResult).toContain("draw")
    expect(localResult).not.toContain("draw_vendor")

    const allResult = await runTool(hooks, root, "c_search", { query: "draw", scope: "all" })
    expect(allResult).toContain("draw")
    expect(allResult).toContain("draw_vendor")
  })

  test("scope filtering in c_references excludes vendor by default", async () => {
    const root = createRoot("cindex-scope-refs")
    writeProject(root, {
      "src/app.c": "int helper(void);\nint app_fn(void) { return helper(); }\n",
      "vendor/lib.c": "int helper(void);\nint vend_fn(void) { return helper(); }\n",
    })

    const hooks = await createPlugin(root)

    const localResult = await runTool(hooks, root, "c_references", { name: "helper" })
    expect(localResult).toContain("src/app.c")
    expect(localResult).not.toContain("vendor/lib.c")

    const allResult = await runTool(hooks, root, "c_references", { name: "helper", scope: "all" })
    expect(allResult).toContain("src/app.c")
    expect(allResult).toContain("vendor/lib.c")
  })

  test("scope defaults to all when no vendor files exist", async () => {
    const root = createRoot("cindex-scope-no-vendor")
    writeProject(root, {
      "app.c": "int my_fn(void) { return 1; }\n",
    })

    const hooks = await createPlugin(root)

    const result = await runTool(hooks, root, "c_symbols", {})
    expect(result).toContain("my_fn")
  })

  test("dir filter restricts symbols to a directory prefix", async () => {
    const root = createRoot("cindex-dir-filter")
    writeProject(root, {
      "src/core/main.c": "int core_fn(void) { return 1; }\n",
      "src/util/helper.c": "int util_fn(void) { return 2; }\n",
    })

    const hooks = await createPlugin(root)

    const coreResult = await runTool(hooks, root, "c_symbols", { dir: "src/core" })
    expect(coreResult).toContain("core_fn")
    expect(coreResult).not.toContain("util_fn")

    const utilResult = await runTool(hooks, root, "c_symbols", { dir: "src/util" })
    expect(utilResult).toContain("util_fn")
    expect(utilResult).not.toContain("core_fn")
  })

  test("visibility filter shows only static or exported symbols", async () => {
    const root = createRoot("cindex-visibility")
    writeProject(root, {
      "app.c": [
        "static int private_fn(void) { return 1; }",
        "int public_fn(void) { return 2; }",
        "",
      ].join("\n"),
    })

    const hooks = await createPlugin(root)

    const staticResult = await runTool(hooks, root, "c_symbols", { visibility: "static" })
    expect(staticResult).toContain("private_fn")
    expect(staticResult).not.toContain("public_fn")

    const exportedResult = await runTool(hooks, root, "c_symbols", { visibility: "exported" })
    expect(exportedResult).toContain("public_fn")
    expect(exportedResult).not.toContain("private_fn")
  })

  test("symBrief shows [static] prefix for static symbols", async () => {
    const root = createRoot("cindex-static-label")
    writeProject(root, {
      "app.c": [
        "static int helper(void) { return 1; }",
        "int main(void) { return helper(); }",
        "",
      ].join("\n"),
    })

    const hooks = await createPlugin(root)

    const result = await runTool(hooks, root, "c_symbols", {})
    expect(result).toContain("[static]")
  })

  test("c_lookup file param disambiguates symbols", async () => {
    const root = createRoot("cindex-lookup-file")
    writeProject(root, {
      "src/a.c": "int dup_fn(void) { return 1; }\n",
      "src/b.c": "int dup_fn(void) { return 2; }\n",
    })

    const hooks = await createPlugin(root)

    const allResult = await runTool(hooks, root, "c_lookup", { name: "dup_fn" })
    expect(allResult).toContain("src/a.c")
    expect(allResult).toContain("src/b.c")

    const filteredResult = await runTool(hooks, root, "c_lookup", { name: "dup_fn", file: "src/b.c" })
    expect(filteredResult).toContain("src/b.c")
    expect(filteredResult).not.toContain("src/a.c")
  })

  test("c_file shows warning and caps at 500 lines", async () => {
    const root = createRoot("cindex-file-cap")
    const lines = Array.from({ length: 600 }, (_, i) => `int line_${i}(void) { return ${i}; }`)
    writeProject(root, {
      "src/big.c": lines.join("\n") + "\n",
    })

    const hooks = await createPlugin(root)

    const result = await runTool(hooks, root, "c_file", { file: "src/big.c" })
    expect(result).toContain("Warning: file has")
    expect(result).toContain("500: ")
    expect(result).not.toContain("501: ")
  })

  test("c_file offset and limit work together", async () => {
    const root = createRoot("cindex-file-slice")
    const lines = Array.from({ length: 10 }, (_, i) => `int line_${i}(void) { return ${i}; }`)
    writeProject(root, {
      "src/small.c": lines.join("\n") + "\n",
    })

    const hooks = await createPlugin(root)

    const result = await runTool(hooks, root, "c_file", { file: "src/small.c", offset: 3, limit: 2 })
    expect(result).toContain("3: ")
    expect(result).toContain("4: ")
    expect(result).not.toContain("5: ")
    expect(result).not.toContain("2: ")
  })

  test("declarations_in shows symbols referenced in header but defined elsewhere", async () => {
    const root = createRoot("cindex-decl-in")
    writeProject(root, {
      "src/api.h": "void my_func(int x);\nstruct MyStruct;\n",
      "src/api.c": "#include \"api.h\"\nvoid my_func(int x) { }\nstruct MyStruct { int field; };\n",
    })

    const hooks = await createPlugin(root)

    const result = await runTool(hooks, root, "c_symbols", { declarations_in: "src/api.h" })
    expect(result).toContain("my_func")
    expect(result).toContain("MyStruct")
  })

  test("c_includes dir lists includes for all files in directory", async () => {
    const root = createRoot("cindex-includes-dir")
    writeProject(root, {
      "src/a.c": "#include <stdio.h>\n#include \"b.h\"\nint a(void) { return 1; }\n",
      "src/b.c": "#include \"b.h\"\nint b(void) { return 2; }\n",
      "src/b.h": "int a(void);\nint b(void);\n",
    })

    const hooks = await createPlugin(root)

    const result = await runTool(hooks, root, "c_includes", { dir: "src" })
    expect(result).toContain("src/a.c")
    expect(result).toContain("src/b.c")
    expect(result).not.toContain("src/b.h")
  })

  test("typedef'd anonymous structs are annotated", async () => {
    const root = createRoot("cindex-typedef-anon")
    writeProject(root, {
      "src/types.h": "typedef struct { int x; int y; } Point;\n",
    })

    const hooks = await createPlugin(root)

    const result = await runTool(hooks, root, "c_symbols", { file: "src/types.h", kind: "struct" })
    expect(result).toContain("typedef'd")
  })

  test("c_call_tree shows indented call tree", async () => {
    const root = createRoot("cindex-call-tree")
    writeProject(root, {
      "src/main.c": "int main(void) { foo(); return 0; }\nvoid foo(void) { bar(); baz(); }\nvoid bar(void) { qux(); }\nvoid baz(void) { }\nvoid qux(void) { }\n",
    })

    const hooks = await createPlugin(root)

    const result = await runTool(hooks, root, "c_call_tree", { name: "foo" })
    expect(result).toContain("foo")
    expect(result).toContain("  bar")
    expect(result).toContain("  baz")
  })

  test("c_search max_results truncates output", async () => {
    const root = createRoot("cindex-search-max")
    const files: Record<string, string> = {}
    for (let i = 0; i < 20; i++) {
      files[`src/mod${i}.c`] = `int myfunc_mod${i}(void) { return ${i}; }\n`
    }
    writeProject(root, files)

    const hooks = await createPlugin(root)

    const result = await runTool(hooks, root, "c_search", { query: "myfunc", max_results: 5 })
    expect(result).toContain("more (use max_results to see all)")
    const lines = result.split("\n").filter((l: string) => l.includes("myfunc"))
    expect(lines.length).toBe(5)
  })

  test("c_struct resolves typedef chain for opaque types", async () => {
    const root = createRoot("cindex-typedef-chain")
    writeProject(root, {
      "src/types.h": "typedef struct _OpaqueHandle OpaqueHandle;\n",
    })

    const hooks = await createPlugin(root)

    const result = await runTool(hooks, root, "c_struct", { name: "OpaqueHandle" })
    expect(result).toContain("opaque type")
    expect(result).toContain("typedef struct _OpaqueHandle OpaqueHandle")
    expect(result).toContain("No visible struct fields")
  })

  test("c_struct resolves typedef chain with underlying fields", async () => {
    const root = createRoot("cindex-typedef-fields")
    writeProject(root, {
      "src/types.h": "typedef struct _Point Point;\nstruct _Point { int x; int y; };\n",
    })

    const hooks = await createPlugin(root)

    const result = await runTool(hooks, root, "c_struct", { name: "Point" })
    expect(result).toContain("via typedef")
    expect(result).toContain("_Point")
    expect(result).toContain("int")
    expect(result).toContain("x")
  })

  test("c_references tracks struct field access", async () => {
    const root = createRoot("cindex-field-refs")
    writeProject(root, {
      "src/main.c": "typedef struct { int count; } Counter;\nvoid inc(Counter *c) { c->count++; }\nint get(Counter *c) { return c->count; }\n",
    })

    const hooks = await createPlugin(root)

    const result = await runTool(hooks, root, "c_references", { name: "count" })
    expect(result).toContain("count")
    expect(result).toContain("src/main.c")
  })
})
