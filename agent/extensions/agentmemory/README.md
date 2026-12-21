# agentmemory

Memory for the agent: recall on every prompt, capture on turn end, and the
`memory_search` / `memory_save` / `memory_get_lesson` / `memory_health` tools.
Vendored from `@agentmemory/pi` so its configuration can be edited.

## The changes

**The whole connection can live in `~/.agentmemory/.env`.** Upstream read the URL only from
the environment, and the file only for the secret, and only when the URL was loopback — so
a remote server needed two environment variables. Now **both** `AGENTMEMORY_URL` and
`AGENTMEMORY_SECRET` are read from that file, wherever the server is.

Three rules survive on purpose: the environment still wins over the file,
`AGENTMEMORY_CREDENTIAL_MODE=explicit` still disables every file read, and
`guardPlaintextBearerAuth` still refuses to send the secret over plaintext HTTP to a
remote host. Storing the secret in a file is a choice about where it lives, not about how
it travels — measured: a plaintext remote URL in `.env` makes the extension refuse to load
rather than leak the bearer token.

The URL half, upstream:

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

## Tests

```sh
cd agent/extensions/agentmemory
node --import ./tests/ts-resolve.mjs --test tests/*.test.mjs
```

`tests/ts-resolve.mjs` maps the bundle's `typebox` import to a small stub, and the
suite drives only the public extension surface (tools, command, hooks) with mocked
`fetch` and temporary spool directories. Coverage is 97.13 % of lines; the remaining
lines are defensive or unreachable from the extension entry point:

| Lines | Why not covered |
| --- | --- |
| `stableStringify` / content event-id branch | every hook passes a host id (`eventId` or `toolCallId`); the content branch is a fallback for direct callers |
| `platformDefaultDataDir` win32 branch | Linux-only test environment (the darwin branch is OS-gated too) |
| `resolveDataDir` `--data-dir` flag branch | the bundle calls it with `args: []`; flags are CLI-only in upstream |
| `withoutImage` replacement branches | hook payloads never put `image_data` at `body.data` |
| `drainSpool` catch / `track` catch | `requestAgentMemory` never throws and spool helpers catch internally |
| `truncateCaptureOutput` object branch | all hook callers pass strings |
| `isLoopbackUrl` catch | called only after `new URL(baseUrl)` already succeeded |

## Updating

Re-copy `dist/index.mjs`, re-apply the `getBaseUrl` patch (the `envFileUrl` helper plus one
line), and re-run the pty probe. Do not edit anything else in the bundle.
