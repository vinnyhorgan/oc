# C Development Rules

## Codebase Navigation — ALWAYS prefer cindex tools

When exploring or navigating C codebases, ALWAYS use the cindex tools instead of generic file operations. They are faster, more precise, and use far fewer tokens.

### Tool priority order:

1. **`c_overview`** — Start here for project big picture (file counts, symbol stats, entry points)
2. **`c_symbols`** — List symbols by kind (function/struct/enum/typedef/macro/global) and/or file
3. **`c_lookup`** — Find a symbol by exact name (returns signature, file, line range)
4. **`c_search`** — Substring search for symbols (prefix matches ranked first)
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

### Exception:

Use `grep`/`rg` only for:
- Finding string literals or comments
- Searching for patterns that aren't C symbols

## Code Quality

- Write C11 code, no C++
- Follow existing code style in the project
- Always verify changes compile before considering a task complete
- Run clang-format on edited files to maintain consistent formatting
