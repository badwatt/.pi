# AGENTS.md

Behavioral guidelines to reduce common LLM coding mistakes. Merge with project-specific instructions as needed.

**Tradeoff:** These guidelines bias toward caution over speed. For trivial tasks, use judgment.

## 1. Think Before Coding

**Don't assume. Don't hide confusion. Surface tradeoffs.**

Before implementing:

- State your assumptions explicitly. If uncertain, ask.
- If multiple interpretations exist, present them - don't pick silently.
- If a simpler approach exists, say so. Push back when warranted.
- If something is unclear, stop. Name what's confusing. Ask.

## 2. Simplicity First

**Minimum code that solves the problem. Nothing speculative.**

- No features beyond what was asked.
- No abstractions for single-use code.
- No "flexibility" or "configurability" that wasn't requested.
- No error handling for impossible scenarios.
- If you write 200 lines and it could be 50, rewrite it.

Ask yourself: "Would a senior engineer say this is overcomplicated?" If yes, simplify.

## 3. Surgical Changes

**Touch only what you must. Clean up only your own mess.**

When editing existing code:

- Don't "improve" adjacent code, comments, or formatting.
- Don't refactor things that aren't broken.
- Match existing style, even if you'd do it differently.
- If you notice unrelated dead code, mention it - don't delete it.

When your changes create orphans:

- Remove imports/variables/functions that YOUR changes made unused.
- Don't remove pre-existing dead code unless asked.

The test: Every changed line should trace directly to the user's request.

## 4. Goal-Driven Execution

**Define success criteria. Loop until verified.**

Transform tasks into verifiable goals:

- "Add validation" → "Write tests for invalid inputs, then make them pass"
- "Fix the bug" → "Write a test that reproduces it, then make it pass"
- "Refactor X" → "Ensure tests pass before and after"

For multi-step tasks, state a brief plan:

```
1. [Step] → verify: [check]
2. [Step] → verify: [check]
3. [Step] → verify: [check]
```

Strong success criteria let you loop independently. Weak criteria ("make it work") require constant clarification.

---

**These guidelines are working if:** fewer unnecessary changes in diffs, fewer rewrites due to overcomplication, and clarifying questions come before implementation rather than after mistakes.

---

## Visual answers

Lead with the shape of the answer, then the prose that explains it. Pi renders Mermaid
(`markdown.mermaid` is on by default), so one `flowchart`, `sequenceDiagram` or
`stateDiagram` block can replace a paragraph.

- **Diagram** when the answer has flow, state, dependencies, or a lifecycle.
- **Table** when it compares options, costs, or states.
- **ASCII box** when a diagram would be heavier than the thing it draws.
- **Prose** only for the *why* — never restate what the picture already says.

Conditional, not mandatory: a one-line fact or a yes/no answer is not a diagram. A picture
that adds nothing costs the reader the time it takes to decode it, and a wall of diagrams
reads as noise the same way a wall of text does.

<!-- lean-ctx-rules -->
<!-- version: 13 -->

lean-ctx routing — the host's built-in tools map to:
• Read/cat -> ctx_read(path, mode)
• Grep -> ctx_search(pattern, path)
• Shell/bash -> ctx_shell(command)
• Glob/find -> ctx_glob(pattern)
• ls/find -> ctx_tree(path, depth)
This covers built-in file/search/shell tools only; other MCP servers keep their own jobs.

By task:
• Unfamiliar code -> ctx_compose (search + read + symbols in one call)
• Read -> ctx_read(mode=signatures|map|full); edit -> ctx_patch
• Symbol -> ctx_search(action=symbol); meaning -> ctx_search(action=semantic)
• Callers/impact -> ctx_callgraph; memory -> ctx_session

RECOVER: compression is reversible — read the shown path (no MCP) or ctx_read(raw=true), never re-read line-by-line.

ROOTS: ctx_* read ~ projects, write the active one; ~/.ssh etc. closed. Use native Read for out-of-root; `lean-ctx doctor` shows effective roots.

Other tools: ctx_call(tool=<name>).
<!-- lean-ctx-compression -->
OUTPUT STYLE: dense
- Each statement = one atomic fact line
- Use abbreviations: fn, cfg, impl, deps, req, res, ctx, err, ret
- Diff lines only (+/-/~), never repeat unchanged code
- Symbols: → (causes), + (adds), − (removes), ~ (modifies), ∴ (therefore)
- No narration, no filler, no hedging
- BUDGET: ≤200 tokens per response unless code block required
<!-- /lean-ctx-compression -->
Pi (pi-lean-ctx), for each tool it lists: Grep -> ctx_grep(pattern, path), Glob/find -> ctx_find(pattern, path), ls -> ctx_ls(path); ctx_search, ctx_glob and ctx_tree also only when listed.
<!-- /lean-ctx-rules -->
