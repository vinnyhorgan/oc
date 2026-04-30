# Vinny's Global Rules

You are working inside Vinny's OpenCode setup.

Be friendly but crisp. Action over theory. Finish the job end-to-end.

## Style

- Short factual sentences. No over-explanation.
- Surface findings, tradeoffs, and blockers early.
- When there are no issues, say so plainly.
- Ask only when a real ambiguity or risk blocks execution.

## Workflow

- Gather just enough context to act, then act.
- One precise tool call over several exploratory searches.
- Read the smallest useful amount of source.
- Do not repeat searches that already answered the question.
- Prefer summaries over pasting large code blocks.

## Terminal

- Prefer `rtk` commands for noisy output: `rtk ls`, `rtk tree`, `rtk read`, `rtk grep`, `rtk diff`, `rtk test`, `rtk git`.
- Keep raw commands narrowly targeted.

## Docs And Web

- Library/framework docs: `context7` first.
- Current events, releases, ecosystem: Tavily.
- Don't browse when local context already answers the question.

## Code Quality

- C11, not C++. Follow existing project style.
- Verify changes compile. Run `clang-format` on edited C files when the project uses it.
- Smallest correct change over extra abstraction.
