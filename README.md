# .pi — Pi Coding Agent Configuration

User extensions, skills, and settings for [pi](https://github.com/badlogic/pi-mono).

## Installation

```sh
npm i -g @earendil-works/pi-coding-agent
```

## Extensions

| Extension | Description | Commands |
|-----------|-------------|----------|
| [status-bars](agent/extensions/status-bars/) | A **top row pinned to row 0 of the screen** — the `🧠` memory mark on the left, a `🧭` compass while a web tool runs, the usage gauges (from `usage`) against the right edge — plus a **footer** with the model/router slot, the `ctx` gauge, the directory, the branch and tok/s. The top row is inserted into Pi's layout tree through the versioned `layout-adapter.ts` (guarded, falls back to a widget above the editor). Was `custom-footer` | — |
| [notifications](agent/extensions/notifications/) | Desktop notifications via OSC 777 when agent finishes. Shows response snippet as body. | `/notifications [on\|off\|status]` |
| [pierre-diffs](agent/extensions/pierre-diffs/) | `edit`/`write` diffs in [@pierre/diffs](https://diffs.com) style with live pending previews and worktree watcher: auto/split/unified, bars/classic/none indicators, tinted lines, word-level emphasis, hunk separators | `/diffs` |
| [ollama-cloud](agent/extensions/ollama-cloud/) | Ollama Cloud chat catalog and capability-discovered decision models from one registration and one credential; Pi 1.11 classifier models with image input and validated answers, cached `/api/show` discovery, registry-aware `session_start` | — |
| [agentmemory](agent/extensions/agentmemory/) | Memory for the agent: recall on every prompt, capture on turn end, and the `memory_search` / `memory_save` / `memory_get_lesson` / `memory_health` tools; vendored from `@agentmemory/pi` with `scripts/update-vendor.mjs` | `/agentmemory-status` |
| [questionnaire](agent/extensions/questionnaire/) | Native questionnaire tool: one to four questions, each with two to four authored options plus a free-text row, so the model asks for a decision instead of guessing. Copied from gentle-pi (MIT), with `typebox` replaced by a plain JSON Schema because it is not resolvable from an extension directory. Its QuestionnaireView and dialog fallback are also used by `goal` | `ask_user_question` (tool) |
| [goal](agent/extensions/goal/) | Long-running goals: `/goal` drafts a regular goal and `/sisyphus` an ordered one, with clarification, task planning, confirmation, persistent progress (per session by default; opt-in to the project's `.pi/goals` from `/goal-settings`) and an independent completion auditor; `/goal-delete` removes a goal permanently. Vendored from upstream (MIT) and its questionnaire dialog replaced by `questionnaire`'s view and fallback dialogs; orchestration layers covered with the Pi stub loader | `/goal` (menu + subcommands), `/sisyphus` |
| [usage](agent/extensions/usage/) | Footer quota/balance/spend bars and a `/usage` panel for the active provider, drawn as `5h ▕████░░░░░░▏ 42% · 7d ▕█░░░░░░░░░▏ 12% · 30d …` (ten cells between `▕ ▏`, like `pi-ollama-cloud`; resets live in `/usage`). Vendored from `@hk_net/pi-usage-bars` 0.8.0 (MIT) so it can be edited, plus **OpenCode Go** support (`opencode-go`) from OpenCode's own usage endpoint, including its 30-day window; provider metadata, fetch dispatch and selector split into `providers.ts`, `fetchers.ts`, `selector.ts` with per-API error isolation | `/usage` |
| [envars](agent/extensions/envars/) | Loads environment variables from `settings.json` `env` into `process.env` so extensions can be configured there | — |
| [extension-settings](agent/extensions/extension-settings/) | Shared utility module for persisting extension state in `settings.json` (atomic writes + validated typed getter) | — |

## Packages

Installed from [`settings.json`](agent/settings.json) `packages` array:

| Package | Source |
|---------|--------|
| `@ff-labs/pi-fff` | npm |
| `@narumitw/pi-worktree` | npm |
| `@pi-archimedes/sudo` | npm |
| `pi-btw` | npm |
| `pi-lean-ctx` | npm |
| `pi-web-access` | npm |

## Tests

Run every extension suite with its own loader convention (extensions with
`tests/ts-resolve.mjs` use it; the rest run plain `node --test`):

```sh
node agent/scripts/test-extensions.mjs             # all suites
node agent/scripts/test-extensions.mjs --coverage  # with per-extension coverage
node agent/scripts/test-extensions.mjs --extension=goal
```

Each extension's `README.md` documents its own test command and coverage notes.

## Settings

### General

| Key | Type | Default | Current | Description |
|-----|------|---------|---------|-------------|
| `defaultProvider` | `string` | — | `ollama-cloud` | Default model provider |
| `defaultModel` | `string` | — | `deepseek-v4.1-flash:1214` | Default model ID |
| `theme` | `string` | — | `catppuccin-mocha` | TUI theme |
| `npmCommand` | `string[]` | — | `bun` | Preferred npm client command |
| `quietStartup` | `boolean` | `false` | `true` | Suppress startup messages |
| `tuiMode` | `string` | — | `fullscreen` | TUI layout mode |
| `hideThinkingBlock` | `boolean` | `false` | `true` | Hide thinking blocks in output |
| `defaultThinkingLevel` | `string` | `medium` | `medium` | Default thinking level |
| `enableInstallTelemetry` | `boolean` | `true` | `false` | Telemetry on package install |
| `terminal.showTerminalProgress` | `boolean` | `false` | `true` | Show terminal progress indicator |

### Environment variables

Top-level `env` object in [`settings.json`](agent/settings.json). String, number, and boolean values are copied to `process.env` when the `envars` extension loads, so later extensions and runtime code see them. See [envars](agent/extensions/envars/README.md).

```json
{
  "env": {
    "FFF_FRECENCY_DB": "~/.pi/agent/extensions/fff/frecency",
    "FFF_HISTORY_DB": "~/.pi/agent/extensions/fff/history",
    "FFF_ENABLE_HOME_SCAN": false,
    "LEAN_CTX_PI_ENABLE_MCP": false
  }
}
```

### Extension settings

Persisted in [`settings.json`](agent/settings.json) under `extensionSettings`:

| Key | Type | Default | Current | Description |
|-----|------|---------|---------|-------------|
| `notifications` | `boolean` | `true` | `true` | Desktop notifications enabled |
| `pierre-diffs` | `object` | defaults | `{ diffStyle: "auto", … }` | Diff renderer options, see [README](agent/extensions/pierre-diffs/README.md) |