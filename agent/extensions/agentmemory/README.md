# agentmemory

Memory for the agent: recall on every prompt, capture on turn end, and the
`memory_search` / `memory_save` / `memory_get_lesson` / `memory_health` tools.
Vendored from `@agentmemory/pi` so its configuration can be edited.

## The one change

The plugin reads its server URL **only** from `AGENTMEMORY_URL` in the environment:

```js
const getBaseUrl = () => (process.env.AGENTMEMORY_URL || "http://localhost:3111")…
```

Its `~/.agentmemory/.env` file existed for the secret alone — the parser filters on
`AGENTMEMORY_SECRET` and drops every other key — so a non-default port meant an
environment variable and nothing else. `getBaseUrl` now falls back to
`AGENTMEMORY_URL` **from `~/.agentmemory/.env`**, parsed with the same rules the secret
already uses (comments, optional quotes, trailing ` # comment`).

Precedence, least surprising first:

| Order | Source |
| --- | --- |
| 1 | `AGENTMEMORY_URL` in the environment |
| 2 | `AGENTMEMORY_URL` in `~/.agentmemory/.env` |
| 3 | `http://localhost:3111` |

```sh
# ~/.agentmemory/.env
AGENTMEMORY_URL=http://127.0.0.1:3111
AGENTMEMORY_SECRET=…
```

Verified in a pty with a temp `HOME`, the variable unset, and `.env` pointing at a fake
daemon: the extension requested `/agentmemory/health` there.

## Layout

| File | Origin |
| --- | --- |
| `index.ts` | thin entry: re-exports the bundle, because pi discovers `agent/extensions/<name>/index.ts` |
| `agentmemory.mjs` | `dist/index.mjs` from the published package, patched in `getBaseUrl` only |
| `skills/` | the package's skills. pi discovers skills from `~/.agents/skills`, not from an extension directory, so vendoring took all 17 of them out of the skill list — each one is symlinked into `~/.agents/skills` so the vendored copy stays the single source |
| `LICENSE` | Apache-2.0, from the package |

`typebox` is a bare import in the bundle and resolves from an extension directory —
measured, not assumed: a probe under `agent/extensions/` imported it and ran.

## Updating

Re-copy `dist/index.mjs`, re-apply the `getBaseUrl` patch (the `envFileUrl` helper plus one
line), and re-run the pty probe. Do not edit anything else in the bundle.
