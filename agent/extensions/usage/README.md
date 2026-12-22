# usage

Quota, balance and spend indicators for the active Pi provider: a footer status
bar, and a `/usage` panel with the readable detail.

**Vendored, not installed.** This was `@hk_net/pi-usage-bars` **0.8.0** (MIT, see
`LICENSE`) copied into the repo so it can be edited — it is no longer consumed
from npm. `index.ts` and `core.ts` are upstream files with one addition, listed
below; everything else in them is unchanged.

## What is different from upstream 0.8.0

**OpenCode Go (`opencode-go`)** and **Ollama Cloud (`ollama-cloud`)** support,
which upstream does not have.

| Piece | Where |
| --- | --- |
| `DEFAULT_OPENCODE_GO_USAGE_ENDPOINT`, `UsageEndpoints.opencodeGo`, `PI_OPENCODE_GO_USAGE_ENDPOINT` override | `core.ts` |
| `extractOpenCodeGoUsageFromPayload`, `fetchOpenCodeGoUsage` | `core.ts` |
| `DEFAULT_OLLAMA_CLOUD_USAGE_ENDPOINT`, `UsageEndpoints.ollamaCloud`, `PI_OLLAMA_CLOUD_USAGE_ENDPOINT` override | `core.ts` |
| `extractOllamaCloudUsageFromPayload`, `fetchOllamaCloudUsage` | `core.ts` |
| Both providers in `ProviderKey`, `PiProviderId`, `PROVIDER_HOSTS`, `providerFromId`, `providerToPiProviderId`, `fetchAllUsages` | `core.ts` |
| `monthly`, `monthlyLabel`, `monthlyResetsAt`, `monthlyResetsIn` on `UsageData` (a third window) | `core.ts` |
| Both providers in `PROVIDERS`, their labels, their dispatch cases, the `30d` lane and the panel's monthly row | `providers.ts`, `fetchers.ts`, `selector.ts`, `index.ts` |
| `tests/opencode-go.test.ts`, `tests/ollama-cloud.test.ts` | new |

**Radius** is the odd one out: it is a prepaid **balance**, not a rate window. Its balance
endpoint wants an organization id, so the read is two steps — list the organizations the
credential can see, then read the first one's `billing/balance`. The money is the whole answer when there is no limit to measure against. `available` is
`credit_balance - reserved`, so `credit - available` is money **held by in-flight requests**,
not money spent: a percentage built from it would move backwards on a top-up and call a
reservation "spend".

It prints as bare money — `$8.72`, no label and no separator — because a prepaid balance has
no label to give: an empty one produced ` · $8.7196` in the footer, stray dots and cents of
noise. A bar appears only when the organization has a **Radius budget**, which is the one honest
denominator — `budgets/usage` reports `used` against `limit` per period. Then the amount
stays in front and the bar fills as the budget is spent, with the same colour rule as every
lane (green, amber past 70%, red past 90%). The fullest budget is the one shown, a monthly
limit is preferred, and its period and reset go in the notice line. With no budget the bar
is absent rather than invented. The organization id is cached per process and forgotten
on a 404, so a moved organization recovers on the next poll instead of erroring for the rest
of the session. Its own protocol: `GET https://radius.pi.dev/v1/organizations`, then
`GET …/v1/organizations/{id}/billing/balance` with the Pi credential as a bearer token.

Ollama Cloud reports `remaining_percent`, so its numbers are inverted into used —
`clamp(round(100 - remaining))`, and a non-finite value counts as spent, which is
what `pi-ollama-cloud` does. A plan with no windows at all falls back to its balance
against the allowance, shown as a notice instead of a lane.

The balance is deliberately **not** appended to the bar: it pushed the row past the
right edge and the gauges are what the row is for.

**It owns the Ollama Cloud bar now.** `pi-ollama-cloud` gates its own status on
`ctx.model?.provider === "ollama-cloud"`, so it turns itself off whenever a router
drives the session. Its bar is disabled in `agent/ollama-cloud.json`
(`"usageStatus": false`), which is the supported switch, and this extension draws
it instead — through the same "follow the model that answered" path as the others.

**Works under a virtual model (autorouter).** `ctx.model` is the session's
*selection* and can name the wrong role: autorouter keeps a virtual model when it
can and otherwise calls `pi.setModel` on the physical one, so while a boss runs on
`minimax` the selection may already point at the `opencode-go` worker. The active
model is therefore **the one selected right now**: the bars are a property of the
model in play — its quota, its balance — so they follow `/model`, model cycling and
every router switch. It follows the transcript only when the selection is a virtual
model, which is a selector and owns no quota endpoint of its own. An earlier version
preferred the last dispatched model, and that showed one provider's quota while a
different provider's model was selected. The dispatched model is read from the
response on `message_end`, one event before `turn_end`, with `turn_end` as the
fallback; a failover moves the bar with it, since `model_select` never fires when the
selection does not change.
Measured with a virtual model alternating providers: the new provider's name replaced
the old one **0.04s** after the turn, and its numbers appeared at 0.79s against a
deliberately 0.80s endpoint. An explicit `/model` still updates the bars at once: that
is the user's decision, not a guess about who is running.

On a 429 failover there is no response to wait for: the router picks the replacement
inside `route()`, so it announces it on pi's bus (`autorouter:model`, `{ provider, id }`)
and the bar follows that too. Measured with a 6s replacement: the bar switched 3.78s
before its answer arrived.

**The gauge itself follows `pi-ollama-cloud`.** Upstream drew an eight-cell
`████░░░░` with no edges, labelled the lanes
`S`/`W`, and appended `⟳ resets in …` twice; the footer now draws
ten cells between edge markers with the window length as the label, and the reset
countdowns live in `/usage` only:

```
5h ▕████░░░░░░▏ 42%  7d ▕█░░░░░░░░░▏ 12%  30d ▕░░░░░░░░░░▏ 7%
```

Filled cells are `floor(percent / 10)`, the same rounding `pi-ollama-cloud` uses. Each lane
names its window from what the provider reports — Codex sends `limit_window_seconds`, so an
18 000-second window reads `5h` and a 604 800-second one `7d`, with no constant to update
when a window changes — and a provider that declares no length gets a word rather than a
bare letter. **MiniMax is the exception**: its payload says only `window_type: "interval"`, so
its five-hour plan interval is a fixed label, chosen by the owner over an uninformative
"Interval", and pinned by a test so it cannot drift back.
The provider name left the status line for the same reason it is absent there: the
footer already names the model, and `/usage` keeps the label on each row.

**Consequence of the third lane**: OpenCode Go is the provider that reports a
30-day window, so its monthly figure is a lane of its own instead of the notice
line it was in the first iteration of this change.

The data comes from OpenCode's own usage endpoint,
`GET https://opencode.ai/zen/go/v1/usage` (merged upstream in
[anomalyco/opencode#16513](https://github.com/anomalyco/opencode/pull/16513)),
authenticated with the same `OPENCODE_API_KEY` the inference calls use — nothing
extra to configure. It reports the account-wide numbers, the same ones the Zen
workspace dashboard shows, over three windows:

| Window | Payload field | Shown as |
| --- | --- | --- |
| 5 hours | `usage.rolling.percent` | the `5h` lane |
| 7 days | `usage.weekly.percent` | the `W` lane |
| 30 days | `usage.monthly.percent` | the `Monthly` line in `/usage` |

The status bar has two lanes, so the 30-day window is reported in the panel's
notice line rather than dropped or squeezed into a lane of its own.

Detection requires both the provider id `opencode-go` **and** a base URL on
`opencode.ai`: the same provider routed through a proxy does not spend OpenCode's
quota, and showing its bars there would be wrong.

`index.ts` is wiring only: provider order/labels and account-value formatting live in
`providers.ts`, the `/usage` picker component in `selector.ts`, and the per-provider
fetch dispatch in `fetchers.ts`. Every provider fetch still carries the shared HTTP
timeout (`DEFAULT_FETCH_TIMEOUT_MS`) and is wrapped in an error boundary so one API's
unexpected throw becomes that provider's error result instead of rejecting the poll.

## Updating

Upstream is copied, not patched by script, so an update is: re-copy
`extensions/usage/{index.ts,core.ts}` and `LICENSE` from the new version,
re-apply the OpenCode Go additions listed above, then run the tests. Keep
`from "./core.js"` in `index.ts`: Pi's bundler resolves that to the `.ts` source,
which is this repo's convention, and the published package uses a bare `./core`.

## Tests

```sh
cd agent/extensions/usage && node --import ./tests/ts-resolve.mjs --test tests/*.test.ts
```

`core.ts` has no sibling imports; the extension wiring and selector use Pi packages,
so tests resolve them through `tests/ts-resolve.mjs` and `tests/pi-stub.mjs`.
