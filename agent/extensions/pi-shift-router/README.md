# pi-shift-router

Local TypeScript fork of [pi-shift-router v1.10.0](https://github.com/green-dalii/pi-shift-router/tree/v1.10.0). Pi discovers `index.ts` automatically; do not install the npm package alongside it. The upstream license is in `LICENSE`.

Use `/router config` and save the changes to the user or project configuration:

- **Judge → Decision model (Beta)** lists classifiers available through Pi, including Clef or Jev when your provider offers them. Pick one from the list; the native classifier catalog is the only decision path. Pi handles authentication for that provider; no separate TypeSafe key is needed.
- **Fast / Smart → Add model → `defaultModel [pi]`** follows `defaultProvider` and `defaultModel` from Pi’s user `settings.json`. The saved chain stores `pi/defaultModel`, not the current model ID. Reload Pi after editing its defaults. If either setting is missing, the router skips this entry and can use the next model in the chain.
- Startup no longer prints the version banner. Routing warnings and `/router status` remain available.
- **Smart read-only (opt-in)** — `routing.smartReadOnly.enabled` (or `/router config` → 🎨 UX settings). On a turn the router decides on the Smart tier, the configured tools (`edit`, `write`, `bash` by default) are dropped from the request payload, struck from Pi's `<tools>` section, and blocked if the model still calls them: Smart plans and reviews, Fast executes. `bash` is in the default set because it is the widest write path (redirection, `sed -i`, `tee`, `patch`); The turn also *lends* read-only inspectors (`grep`, `find`, `ls`) when the session does not already have them, and restores the session's own tool set at the end of the turn — nothing is written to `settings.json`, and Fast turns are untouched. A `before_provider_request` filter stays as a second line of defence in case a host ignores the tool-set change.
- **Judge-picked failover (opt-in)** — `routing.failover.judgePicks`. When a model fails with a credit, quota or rate-limit signature, the decision judge chooses the replacement among the healthy models of the same tier (cost and context window in the criteria) instead of taking the first by priority. Any failure falls back to the priority order. `routing.failover.billingCooldownMs` (default 6h) sets how long a `402` keeps a model out of rotation.

Both options default off. Run the tests with `node --test tests/*.test.ts` from this directory.

## What this fork drops

To keep the router small, these upstream features are gone. They are not stubs: the commands, config keys and UI rows no longer exist.

| Removed | Why |
|---|---|
| Task-level orchestration (CTO → Fast subagents, rounds/escalation caps) | Needs the `subagent` tool from pi-subagents; without it `shouldOrchestrate` was always false, so the whole subsystem was loaded, configurable and inert. |
| Post-turn acceptance audit | Only ran at the end of an orchestrated turn, so it never ran here. |
| Per-session profiles (`--shift-router-profile`, `/router profile`) | Tier presets; the router now resolves `pi/defaultModel` directly instead. |
| `tui/model-picker.ts` | Unreachable: its TUI branch was only entered from the non-TUI path of the tier editor. |
| Legacy `typesafe-decisions` transport | Superseded by Pi's classifier catalog. Judge LLM chains (`fast-chain`, `custom`) are unchanged. |

Editing `src/` needs no build step or npm dependencies.
