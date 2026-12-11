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
| Left | Up to three marks, **left-packed in a fixed order**: `🧠` **agentmemory**, `🧭` **autorouter**, `🪶` **lean-ctx**. A mark that is absent takes no room, so with no memory running the router's compass sits in the first column instead of leaving a hole. `🧭` is a compass because the router's job is choosing which way a request goes, and it shows while autorouter is **enabled** — not only while it drives a phase. That needed a second status key from the router (`autorouter-enabled`): its label key only exists for the duration of a phase, so following it made the mark flicker with every task. It also needed an event (`autorouter:enabled`), because a status value changes without pi repainting another extension's bar. `🪶` is a feather for a context trimmed to fit; lean-ctx publishes no status, so the session knowing its `ctx_*` tools is the signal. The memory mark keeps its own rule: `🧠` only while it works. The plugin publishes `🧠 agentmemory` when its daemon answers and `🧠 agentmemory off` when it does not; the mark is drawn for the first and hidden for the second, so its presence answers "is memory on?" without the reader decoding a colour. A dim mark for `off` was tried first and dropped: on a terminal with a colour emoji font it looks exactly like the healthy one, and a loaded plugin that says nothing at all draws nothing either |
| Right | The usage gauges the vendored `usage` extension publishes, under the status key `usage`, against the right edge, keeping its own colours. `ollama-usage` (**pi-ollama-cloud**'s own bar) is **ignored on purpose**: `usage` draws the Ollama Cloud gauges now, so re-enabling that plugin's `usageStatus` would otherwise put a second Ollama set on screen. Ignored means nowhere — the footer skips it too |

The gap is computed with the ANSI escapes stripped. Measuring `String.length` on
the usage strings made the gap one space, because those strings arrive already
coloured — the gauges sat at the left edge while the unit test passed, since its
fake theme put no escapes in the values.

## Bottom bar

| Segment | Description |
| --- | --- |
| `◆ provider/model` | Current model + thinking level indicator (◆ color: high=warning, medium=accent, low=dim, off=muted). **While autorouter drives, this slot shows the router's phase instead** — `◆ 🦾 work · opencode-go/flash · 2/3`, `◆ 🧠 plan · ollama-cloud/astra`, `◆ 🧐 review · opencode-go/cheap · 1/2` — coloured by role (plan=accent, work=success, review=warning), and the model returns when autorouter clears its status. The router names `provider/model`, not just the model, because the same id can exist under two providers and a failover between them would otherwise be invisible |
| `ctx gauge` | Context window usage in gentle-shell's shape — `ctx ▰▰▰▰▱▱▱▱  45%`: the `ctx` label, eight cells filled in proportion and rounded, **two spaces**, then the percentage. Colours are gentle-shell's too: **amber at 80%, red at 95%** (success below). The gap after the bar is wider than the one after the label on purpose: `▱` is an ambiguous-width character, most terminals draw it double-width, and a single space read as none. The input/output token counts are deliberately not shown — the user removed them. gentle-shell also appends `(N to compact)`; this bar does not, because the estimate depends on a reserve Pi does not expose here and the user was cutting width, not adding it |
| `⌂ cwd` | Last 2 segments of working directory |
| `🌿 branch` | Current git branch (if any). The mark is U+E0A0, a Nerd Font glyph — with a plain font it shows as a box; `U+F418` and `U+F126` are the alternatives, named next to `BRANCH_MARK` |
| `tok/s` | Output tokens per second from last agent turn |
| `query time` | Wall-clock duration of last agent turn |

Any status that is not claimed by the top bar is shown here, unchanged and dim.

## Interactions

- **autorouter** publishes its phase under the status key `autorouter`. While that key is set, its label takes over the model slot and is removed from the trailing extension-status segment, so the phase is never shown twice. Nothing is hard-wired: any extension that sets that key gets the same treatment, and clearing the key restores the model.

## Commands

None. The bars install themselves on `session_start` and are dropped on
`session_shutdown`; a reload replaces both.

## Files

| File | Purpose |
| --- | --- |
| `index.ts` | Extension wiring: the pinned row, the footer, the status snapshot between them, event handlers |
| `format.ts` | Pure helpers (formatting, segment rendering, `renderTopBar`, router-label parsing). No runtime Pi dependencies |
| `format.test.ts` | Unit tests for `format.ts` |

## Tests

```sh
node --test agent/extensions/status-bars/format.test.ts
```
