# status-bars

Two bars: a **pinned row above the input** with the memory mark on the left and the
usage gauges against the right edge, and a **footer** with the session stats.

```
🧠                          5h ▕███████░░░▏ 72% 7d ▕██████░░░░▏ 67% 5h ▕████░░░░░░▏ 42%
◆ provider/model | ctx ▰▰▰▰▱▱▱▱  45% | ⌂ dir |  branch | 12.4 tok/s
```

Two rows instead of one because one line had stopped fitting: the model, the
context gauge, the directory, the branch and two sets of quota bars competed for
the same row, and at 80 columns the usage bars were truncated away entirely.

## Why the top row is at the top

Pi has no public top region. `WidgetPlacement` is `"aboveEditor" | "belowEditor"`,
and `ctx.ui.setHeader` replaces the **startup banner**, which is part of the
conversation: as soon as a session fills the screen the header scrolls away —
exactly when a quota bar is worth having. A `setHeader` implementation was tried
first and did scroll away in real use.

The row is therefore inserted into Pi's own layout tree, the way gentle-shell does
it: `tui.layoutRoot[Symbol.for("@earendil-works/pi-tui/layout-node")]()` is wrapped
in a vertical stack of `[top row, Pi's frame]`. Pi keeps its scrolling, editor and
footer untouched inside the frame.

**This is Pi internals, not an API.** It only runs in fullscreen mode, it is wrapped
in `try/catch`, and if `layoutRoot` or the symbol is missing the bar falls back to a
widget above the editor — same line, always on screen, one row above the prompt. A Pi
release that moves these internals costs the top position, not the bars. The wrapper
is removed on dispose, so a reload cannot stack two rows.

Verified by reconstructing the screen grid from a real pty, after the transcript was
flooded past one screen: the bar sits on **row 0** of 30, memory at column 0 and the
gauges ending at the right edge, with Pi's frame and the footer unchanged below.

## Top row

| Side | Content |
| --- | --- |
| Left | Three marks, **left-packed in a fixed order**: `🧠` **agentmemory**, `🧭` **web**, `🪶` **lean-ctx**. A mark that is absent takes no room, so with no memory running the compass sits in the first column instead of leaving a hole. `🧭` is a compass for a web search or fetch, and it shows only while one is in flight: `tool_execution_start` adds a call to a counter and `tool_execution_end` takes it away, which covers calls that never reach `tool_call` (a blocked or aborted one still ends) and survives sibling calls running in parallel. The tool is recognised by its name, lower-cased with separators removed and matched against `websearch`, `fetchcontent` and `sourcecheck`, so it catches pi-web-access's `web_search`, a renamed one, and the `mcp__radius__tools_webSearch_run` shape of an MCP server — while `ctx_search` or a repo-code search, which run locally, do not turn it. pi-web-access publishes no status, so the running tools are the signal — momentary, unlike the feather. `🪶` is a feather for a context trimmed to fit; lean-ctx publishes no status either, so the session knowing its `ctx_*` tools is the signal. The memory mark keeps its own rule: `🧠` only while it works. The plugin publishes `🧠 agentmemory` when its daemon answers and `🧠 agentmemory off` when it does not; the mark is drawn for the first and hidden for the second, so its presence answers "is memory on?" without the reader decoding a colour. A dim mark for `off` was tried first and dropped: on a terminal with a colour emoji font it looks exactly like the healthy one, and a loaded plugin that says nothing at all draws nothing either |
| Right | The usage gauges the vendored `usage` extension publishes, under the status key `usage`, against the right edge, keeping its own colours. `ollama-usage` (**pi-ollama-cloud**'s own bar) is **ignored on purpose**: `usage` draws the Ollama Cloud gauges now, so re-enabling that plugin's `usageStatus` would otherwise put a second Ollama set on screen. Ignored means nowhere — the footer skips it too |

The gap is computed with the ANSI escapes stripped. Measuring `String.length` on
the usage strings made the gap one space, because those strings arrive already
coloured — the gauges sat at the left edge while the unit test passed, since its
fake theme put no escapes in the values.

## Bottom bar

| Segment | Description |
| --- | --- |
| `◆ provider/model` | Current model + thinking level indicator (◆ color: high=warning, medium=accent, low=dim, off=muted) |
| `ctx gauge` | Context window usage in gentle-shell's shape — `ctx ▰▰▰▰▱▱▱▱  45%`: the `ctx` label, eight cells filled in proportion and rounded, **two spaces**, then the percentage. Colours are gentle-shell's too: **amber at 80%, red at 95%** (success below). The gap after the bar is wider than the one after the label on purpose: `▱` is an ambiguous-width character, most terminals draw it double-width, and a single space read as none. The input/output token counts are deliberately not shown — the user removed them. gentle-shell also appends `(N to compact)`; this bar does not, because the estimate depends on a reserve Pi does not expose here and the user was cutting width, not adding it |
| `⌂ cwd` | Last 2 segments of working directory |
| `🌿 branch` | Current git branch (if any). The mark is U+E0A0, a Nerd Font glyph — with a plain font it shows as a box; `U+F418` and `U+F126` are the alternatives, named next to `BRANCH_MARK` |
| `tok/s` | Output tokens per second from last agent turn |
| `query time` | Wall-clock duration of last agent turn |

Any status that is not claimed by the top bar is shown here, unchanged and dim.

## Commands

None. The bars install themselves on `session_start` and are dropped on
`session_shutdown`; a reload replaces both.

## Files

| File | Purpose |
| --- | --- |
| `index.ts` | Extension wiring: the pinned row, the footer, the status snapshot between them, event handlers |
| `layout-adapter.ts` | Versioned guard around Pi's fullscreen `layout-node` internals; reports `{ installed: false }` when the shape is missing or changes so the widget fallback stays in charge |
| `format.ts` | Pure helpers (formatting, segment rendering, `renderTopBar`). No runtime Pi dependencies |
| `format.test.ts`, `tests/layout-adapter.test.ts`, `tests/index.test.ts` | Unit tests for formatting, the layout adapter and the extension wiring |

## Tests

```sh
cd agent/extensions/status-bars
node --import ./tests/ts-resolve.mjs --test format.test.ts tests/*.test.ts
```
