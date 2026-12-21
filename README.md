# .pi — Pi Coding Agent Configuration

User extensions, skills, and settings for [pi](https://github.com/badlogic/pi-mono).

## Installation

```sh
npm i -g @earendil-works/pi-coding-agent
```

## Extensions

| Extension | Description | Commands |
|-----------|-------------|----------|
| [status-bars](agent/extensions/status-bars/) | A **top row pinned to row 0 of the screen** — the `🧠` memory mark on the left, a `🧭` compass while a web tool runs, the usage gauges (from `usage`) against the right edge — plus a **footer** with the model/router slot, the `ctx` gauge, the directory, the branch and tok/s. The top row is inserted into Pi's layout tree the way gentle-shell does (internals, guarded, falls back to a widget above the editor). Was `custom-footer` | — |
| [notifications](agent/extensions/notifications/) | Desktop notifications via OSC 777 when agent finishes. Shows response snippet as body. | `/notifications [on\|off\|status]` |
| [pierre-diffs](agent/extensions/pierre-diffs/) | `edit`/`write` diffs in [@pierre/diffs](https://diffs.com) style: auto/split/unified, bars/classic/none indicators, tinted lines, word-level emphasis, hunk separators | `/diffs` |
| [autorouter](agent/extensions/autorouter/) | Boss/worker router: a decision model picks the role, the boss plans and reviews, the worker implements; native compaction summaries retry once after output truncation, without lowering the model's output cap; optional cheaper `reviewer` chain, explicit unverified-work handoff, per-model effort levels, dollar cost against a savings baseline, proportional failover cooldowns, scoped diffs, and an hjkl-driven config menu | `/autorouter`, `Ctrl+Shift+R` |
| [ollama-clef](agent/extensions/ollama-clef/) | Registers Ollama Cloud's Clef (`clef:27b`) as a Pi decision model, usable as the ShiftRouter judge | — |
| [questionnaire](agent/extensions/questionnaire/) | Native questionnaire tool: one to four questions, each with two to four authored options plus a free-text row, so the model asks for a decision instead of guessing. Copied from gentle-pi (MIT), with `typebox` replaced by a plain JSON Schema because it is not resolvable from an extension directory. Its QuestionnaireView and dialog fallback are also used by `goal` | `ask_user_question` (tool) |
| [goal](agent/extensions/goal/) | Long-running goals: `/goal` drafts a regular goal and `/sisyphus` an ordered one, with clarification, task planning, confirmation, persistent progress (per session by default; opt-in to the project's `.pi/goals` from `/goal-settings`) and an independent completion auditor; `/goal-delete` removes a goal permanently. Vendored from `pi-goal-x` 0.37.1 (MIT) and its questionnaire dialog replaced by `questionnaire`'s view and fallback dialogs | `/goal`, `/sisyphus`, `/goal-status`, `/goal-delete`, `/goal-settings`, … |
| [usage](agent/extensions/usage/) | Footer quota/balance/spend bars and a `/usage` panel for the active provider, drawn as `5h ▕████░░░░░░▏ 42% · 7d ▕█░░░░░░░░░▏ 12% · 30d …` (ten cells between `▕ ▏`, like `pi-ollama-cloud`; resets live in `/usage`). Vendored from `@hk_net/pi-usage-bars` 0.8.0 (MIT) so it can be edited, plus **OpenCode Go** support (`opencode-go`) from OpenCode's own usage endpoint, including its 30-day window | `/usage` |
| [envars](agent/extensions/envars/) | Loads environment variables from `settings.json` `env` into `process.env` so extensions can be configured there | — |
| [extension-settings](agent/extensions/extension-settings/) | Shared utility module for persisting extension state in `settings.json` | — |

## Packages

Installed from [`settings.json`](agent/settings.json) `packages` array:

| Package | Source |
|---------|--------|
| `pi-lean-ctx` | npm |
| `pi-mcp-adapter` | npm |
| `pi-ollama-cloud` | npm |

## Settings

### General

| Key | Type | Default | Current | Description |
|-----|------|---------|---------|-------------|
| `defaultProvider` | `string` | — | `ollama-cloud` | Default model provider |
| `defaultModel` | `string` | — | `deepseek-v4.1-flash` | Default model ID |
| `theme` | `string` | — | `catppuccin-mocha` | TUI theme |
| `npmCommand` | `string[]` | — | `pnpm` | Preferred npm client command |
| `quietStartup` | `boolean` | `false` | `true` | Suppress startup messages |
| `hideThinkingBlock` | `boolean` | `false` | `true` | Hide thinking blocks in output |
| `defaultThinkingLevel` | `string` | `medium` | `medium` | Default thinking level |
| `enableInstallTelemetry` | `boolean` | `true` | `false` | Telemetry on package install |
| `terminal.showTerminalProgress` | `boolean` | `false` | `true` | Show terminal progress indicator |

### Environment variables

Top-level `env` object in [`settings.json`](agent/settings.json). String, number, and boolean values are copied to `process.env` when the `envars` extension loads, so later extensions and runtime code see them. See [envars](agent/extensions/envars/README.md).

```json
{
  "env": {
    "FFF_WARN_HOME_SCAN": false
  }
}
```

### Extension settings

Persisted in [`settings.json`](agent/settings.json) under `extensionSettings`:

| Key | Type | Default | Current | Description |
|-----|------|---------|---------|-------------|
| `notifications` | `boolean` | `true` | `true` | Desktop notifications enabled |
| `pierre-diffs` | `object` | defaults | `{ diffStyle: "unified", … }` | Diff renderer options, see [README](agent/extensions/pierre-diffs/README.md) |