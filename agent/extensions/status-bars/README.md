# status-bars

Two compact TUI bars: a **top bar** with the memory mark on the left and the usage
gauges on the right, and a **bottom bar** with the session stats. Replaces Pi's
built-in header and footer on session start.

Two rows instead of one because one line had stopped fitting: the model, the
context gauge, the directory, the branch and two sets of quota bars competed for
the same row, and at 80 columns the usage bars were truncated away entirely.

```
🧠                     5h ▕███████░░░▏ 72% 7d ▕██████░░░░▏ 67% 5h ▕████░░░░░░▏ 42% …
◆ provider/model | ctx ▰▰▰▰▱▱▱▱  45% | ⌂ dir |  branch | 12.4 tok/s
```

## Top bar

| Side | Content |
| --- | --- |
| Left | The `🧠` mark from **agentmemory**, **accent** while the daemon answers and **dim** while it does not. The plugin publishes `🧠 agentmemory` / `🧠 agentmemory off`; the word said in eight characters what the colour says in one. Whether the emoji renders in colour or monochrome belongs to the terminal and its font, so `dim` reads as "off" in most setups. Nothing published → nothing drawn |
| Right | The usage gauges other extensions publish: `ollama-usage` (**pi-ollama-cloud**) and `@hk_net/pi-usage-bars`, in that order, against the right edge. Both are shown at once, each keeping its own colours, two spaces apart |

`setHeader` is not the startup banner: Pi keeps the header above the conversation
and repaints it, so this is a real bar. The header factory receives no footer data,
so the footer — which does get the extension statuses — records what the top bar
shows and asks for one repaint when it changes.

## Bottom bar

| Segment | Description |
| --- | --- |
| `◆ provider/model` | Current model + thinking level indicator (◆ color: high=warning, medium=accent, low=dim, off=muted). **While autorouter drives, this slot shows the router's phase instead** — `◆ 🦾 work · flash · 2/3`, `◆ 🧠 plan · astra`, `◆ 🧐 review · cheap · 1/2` — coloured by role (plan=accent, work=success, review=warning), and the model returns when autorouter clears its status |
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
| `index.ts` | Extension wiring: two bars, the status snapshot between them, event handlers |
| `format.ts` | Pure helpers (formatting, segment rendering, `renderTopBar`, router-label parsing). No runtime Pi dependencies |
| `format.test.ts` | Unit tests for `format.ts` |

## Tests

```sh
node --test agent/extensions/status-bars/format.test.ts
```
