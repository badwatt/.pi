# custom-footer

Custom TUI status bar with real-time session stats. Replaces the default footer on session start.

## Displayed info

| Segment            | Description                                                                                          |
| ------------------ | ---------------------------------------------------------------------------------------------------- |
| `◆ provider/model` | Current model + thinking level indicator (◆ color: high=warning, medium=accent, low=dim, off=muted). **While autorouter drives, this slot shows the router's phase instead** — `◆ 🦾 work · flash · 2/3`, `◆ 🧠 plan · astra`, `◆ 🧐 review · cheap · 1/2` — coloured by role (plan=accent, work=success, review=warning), and the model returns when autorouter clears its status |
| `ctx gauge`        | Context window usage in gentle-shell's shape — `ctx ▰▰▰▰▱▱▱▱  45%`: the `ctx` label, eight cells filled in proportion and rounded, **two spaces**, then the percentage. Colours are gentle-shell's too: **amber at 80%, red at 95%** (success below). The gap after the bar is wider than the one after the label on purpose: `▱` is an ambiguous-width character, most terminals draw it double-width, and a single space read as none. The input/output token counts are deliberately not shown — the user removed them. gentle-shell also appends `(N to compact)`; this footer does not, because the estimate depends on a reserve Pi does not expose here and the user was cutting width, not adding it |
| `◷ elapsed`        | Time since session start (auto-updates every 30s)                                                    |
| `⌂ cwd`            | Last 2 segments of working directory                                                                 |
| `⎇ branch`         | Current git branch (if any)                                                                          |
| `tok/s`            | Output tokens per second from last agent turn                                                        |
| `query time`       | Wall-clock duration of last agent turn                                                               |

## Interactions

- **autorouter** publishes its phase under the status key `autorouter`. While that key is set, its label takes over the model slot and is removed from the trailing extension-status segment, so the phase is never shown twice. Nothing is hard-wired: any extension that sets that key gets the same treatment, and clearing the key restores the model.
- **agentmemory** publishes `🧠 agentmemory` or `🧠 agentmemory off`, and this footer reduces it to the emoji: **accent while the daemon answers, dim while it does not**. The word said in eight characters what the colour says in one, and it took more room than every other status together; the state is still visible at a glance. Whether the emoji is drawn in colour or monochrome is the terminal's and the font's decision, so `dim` reads as "off" in most setups — with a colour-emoji font that forces colour, both states look the same. Every other extension's status is shown unchanged and dim, and a status is never reduced unless its key is `agentmemory`.

## Commands

None. The footer installs automatically on session start in interactive (`tui`) mode.

## Events tracked

- `session_start` / `session_switch` — resets counters, installs footer
- `agent_start` / `agent_end` — tracks TPS + query duration
- `turn_end` — accumulates token usage
- `session_tree` / `session_fork` — recalculates totals
- `session_shutdown` — disposes the footer (idempotent)

## Files

| File             | Purpose                                                                                      |
| ---------------- | -------------------------------------------------------------------------------------------- |
| `index.ts`       | Extension wiring: event handlers, footer lifecycle                                           |
| `format.ts`      | Pure helpers (formatting, usage aggregation, segment rendering, router-label parsing). No runtime Pi dependencies. |
| `format.test.ts` | Unit tests for `format.ts`                                                                   |

## Tests

```sh
node --test agent/extensions/custom-footer/format.test.ts
```
