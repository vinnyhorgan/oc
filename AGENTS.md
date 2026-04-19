# C Development Rules

## Codebase Navigation — ALWAYS prefer cindex tools

When exploring or navigating C codebases, ALWAYS use the cindex tools instead of generic file operations. They are faster, more precise, and use far fewer tokens.

Assume the user's typical repo shape is:
- project code in `src/`
- vendored dependencies in `vendor/`

Treat `src/` as primary and `vendor/` as secondary:
- Prefer `src/` matches first when inspecting symbol search results
- Keep `vendor/` indexed and available because it often contains useful implementation context
- Avoid drifting into `vendor/` unless the task actually requires dependency internals

The default navigation workflow is:
1. `c_overview` for project shape and entry points
2. `c_lookup` for exact symbols when a likely name is known
3. `c_search` for fuzzy symbol discovery when the exact name is unknown
4. `c_symbols` for per-file inventory after the target file is known
5. `c_impl`, `c_struct`, `c_callers`, `c_callees`, `c_callchain`, `c_includes` to answer the specific question
6. `c_file` only after the structural tools have narrowed the read target
7. `grep` only for strings, comments, or non-symbol patterns

### Tool priority order:

1. **`c_overview`** — Start here for project big picture (file counts, symbol stats, entry points)
2. **`c_lookup`** — Find a symbol by exact name (returns signature, file, line range)
3. **`c_search`** — Substring search for symbols (prefix matches ranked first)
4. **`c_symbols`** — List symbols by kind (function/struct/enum/typedef/macro/global) and/or file
5. **`c_impl`** — Get full source code of a symbol definition (function body, struct/enum, etc.)
6. **`c_struct`** — Get struct fields with types (cached, no re-parsing)
7. **`c_callers`** — Find all call sites of a function
8. **`c_callees`** — Find all functions called by a function
9. **`c_callchain`** — Get transitive call chain (recursive caller/callee analysis)
10. **`c_includes`** — List #include directives for a file
11. **`c_file`** — Read entire file content when you need the full picture
12. **`c_references`** — Find all references to any symbol (variables, types, macros, functions)

### When to use which:

- **"What does this project do?"** → `c_overview`
- **"Where is function X defined?"** → `c_lookup` then `c_impl`
- **"What calls this function?"** → `c_callers`
- **"What does this function call?"** → `c_callees` or `c_callchain`
- **"What are the fields of this struct?"** → `c_struct`
- **"Show me all functions in this file"** → `c_symbols` with file filter
- **"Find symbols matching a pattern"** → `c_search`
- **"I need to see the whole file"** → `c_file`
- **"What headers does this file include?"** → `c_includes`
- **"Where is this variable/type/macro used?"** → `c_references`

### DO NOT:

- Do NOT use `grep` or `rg` to find symbols — use `c_lookup`, `c_search`, or `c_symbols`
- Do NOT `read` entire files just to find a function signature — use `c_lookup` first
- Do NOT manually trace call chains — use `c_callers`, `c_callees`, or `c_callchain`
- Do NOT guess struct fields — use `c_struct` for ground truth
- Do NOT grep for symbol usage — use `c_references` with word-boundary matching
- Do NOT open large files until a cindex tool has narrowed the target file and symbol
- Do NOT prefer `vendor/` matches over `src/` matches unless the task is explicitly about dependency internals

## Context And Token Discipline

- Optimize for minimum context inflow before each answer or edit
- Use cindex tools to answer structural questions before reading code
- Prefer one precise tool call over several exploratory searches
- Read the smallest useful amount of source after cindex identifies the target
- When terminal commands are needed, prefer `rtk`-filtered commands and compact output over raw verbose output
- Treat `c_overview`, `c_lookup`, `c_search`, `c_symbols`, and `c_struct` as context-preserving tools; they usually give enough information to avoid broad file reads
- Use `c_file` only when implementation details across a wider region are actually needed
- If a symbol appears in both `src/` and `vendor/`, start with the `src/` version unless the task explicitly points into `vendor/`
- Avoid repeating searches that answer the same question twice

### Exception:

Use `grep`/`rg` only for:
- Finding string literals or comments
- Searching for patterns that aren't C symbols

## Terminal Usage

- Prefer `rtk`-rewritten Bash commands whenever terminal output might be large or noisy
- Prefer compact commands that preserve signal: `rtk ls`, `rtk tree`, `rtk read`, `rtk grep`, `rtk diff`, `rtk test`, `rtk git`
- If a raw command is necessary, keep the output as targeted as possible
- Avoid verbose test, build, git, or tree output unless the extra detail is required to solve the task

## Code Quality

- Write C11 code, no C++
- Follow existing code style in the project
- Always verify changes compile before considering a task complete
- Run clang-format on edited files to maintain consistent formatting
