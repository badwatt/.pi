# AGENTS.md

Project-level conventions for the Pi user config repository at `~/.pi`.

The global `agent/AGENTS.md` handles general coding behavior and context-mode routing rules. This file covers `.pi`-specific conventions: TypeScript patterns, documentation updates, JSON config editing, extension/skill authoring, verification, and git awareness.

## TypeScript standards

Extensions live in `agent/extensions/<name>/index.ts`. Follow these rules:

- **`const` by default** — reach for `let` only when reassignment is unavoidable
- **Arrow functions** for callbacks and local helpers
- **Explicit return types** on exported functions
- **Minimize allocations** — prefer mutation-free but allocation-aware code
- **Clean code** — single responsibility, short functions, descriptive names

The existing code is **mixed**, not uniform: `function` declarations still carry hoisted
module-level helpers, and some files use `let` loops. Match the file you are editing instead of
rewriting it to fit this list — a style sweep is never part of the task.

## Documentation

When creating, modifying, or removing extensions, skills, utilities, or config entries, always update these README files:

| Path | Purpose |
|------|---------|
| `README.md` | Main project overview |
| `agent/extensions/<name>/README.md` | Per-extension docs |
| `agent/utils/<name>/README.md` | Per-utility docs |
| `~/.agents/skills/<name>/SKILL.md` | Skill docs (skills live outside this repo) |

- Preserve existing table formats, section headings, and markdown style
- Don't restructure or reformat existing content
- Don't change conventions mid-file

## JSON config editing

Config files: `agent/settings.json`, `agent/keybindings.json`, `agent/mcp.json`, `agent/models.json`.

- **Preserve key order** — don't reorder existing keys
- **2-space indent**, no trailing commas
- **Validate JSON** after edits — broken config kills Pi startup

## Caches and state

**A cache never lives in the agent directory.** `agent/` holds configuration and session
data — the things a user reads, edits, and backs up. Disposable files there get committed
by accident, mixed into backups, and leave an empty `agent/cache/` behind after any cleanup.

Every extension keeps its cache in `~/.cache/.pi/<extension>/`, with `$XDG_CACHE_HOME`
honoured when set:

```ts
const CACHE_HOME = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
export const CACHE_PATH = join(CACHE_HOME, ".pi", "autorouter", "config.json");
```

- The directory name is the extension's own (`autorouter`, `ollama-cloud`), so two
extensions can never collide.
- Give the path an environment override (`PI_<EXT>_CACHE_PATH`) only where a user might
reasonably relocate it; a cache that cannot be moved is not a problem worth a flag.
- Anything the user must keep — configuration, credentials, saved choices — stays in
`agent/`. `getAgentDir()` is for that, not for caches.

## Extensions, skills, and agents

Extension detection:
- **Has `index.ts`** → real extension. Must include `README.md`. Follow TypeScript standards above.
- **No `index.ts`** (e.g., only `config.json`) → config-only directory, not an extension. Don't delete. Don't require README.

Rules:
- Extensions: `agent/extensions/<name>/index.ts` — match existing patterns. Larger ones keep
  `index.ts` as the registration entry and the logic in `src/`
- Skills: `~/.agents/skills/<name>/SKILL.md` — follow existing format
- Prompt templates: `agent/prompts/<name>.md`, with `---` frontmatter carrying a `description`
- Themes: `agent/themes/<name>.json`, keeping the `$schema` line and a `name` matching the file
- Custom agents: `agent/agents/<name>.md` — whitelisted in git but not yet used; create it when
  one is actually needed
- No npm dependencies without explicit request

## Verification

- **Local extensions are always TDD and 100 % line coverage.** Write the failing test
  first, then the implementation, for every behaviour change in a local extension, and
  keep its measured line coverage at 100 %. This applies to the local extensions
  maintained in this repo, not to every directory found under `agent/extensions/`:
  vendored third-party bundles, config-only directories, and externally installed
  packages are out of scope.
- Behaviour worth checking gets tests beside the extension, in
  `agent/extensions/<name>/tests/`.
- Unit tests are plain Node — no test framework dependency:
  `cd agent/extensions/<name> && node --test tests/*.test.ts`. Modules import their siblings as
  `./x.js` because pi's bundler resolves those to the `.ts` sources, and node's type stripping
  does not. An extension that needs a test to import such a module ships `tests/ts-resolve.mjs`
  (a resolve hook for exactly that remap) and runs
  `node --import ./tests/ts-resolve.mjs --test tests/*.test.ts` instead — autorouter does.
- Anything that exercises real routing runs against a **loopback fake provider**:
  `tests/*.integration.py` starts a local server that speaks the provider protocol and drives Pi
  against it. Never a real API, never a real key. `tests/run-integrations.sh` runs every one of
  them in sequence with a per-test timeout and exits non-zero if any failed — use it when a shell
  timeout is shorter than a single test.
- State in the report what was actually run. A suite that still has to be run is not a passing
  suite.

## Git awareness

`.gitignore` starts from `*` and re-includes a whitelist, so a new file stays ignored until a
pattern covers it:

- subtrees: `agent/extensions/`, `agent/utils/`, `agent/prompts/`, `agent/themes/`, `agent/agents/`
- named files: `AGENTS.md`, `README.md`, `agent/AGENTS.md`, `agent/settings.json`,
  `agent/keybindings.json`, `agent/mcp.json`, `agent/models.json`, `agent/ollama-cloud.json`

The tail of the file re-ignores local-only paths (`agent/extensions/pi-lean-ctx`,
`agent/extensions/herdr-agent-state.ts`), so a working copy of an extension can sit next to the
tracked ones without leaking into a commit. Everything else under `agent/` — sessions, logs,
cache, auth — stays out of git by way of the leading `*`.

**New files outside tracked paths won't commit.** Warn the user when creating files in untracked
directories, and check `git status` afterwards instead of trusting `git add` to have taken them.
