# usage-bars

Quota, balance and spend indicators for the active Pi provider: a footer status
bar, and a `/usage` panel with the readable detail.

**Vendored, not installed.** This is `@hk_net/pi-usage-bars` **0.8.0** (MIT, see
`LICENSE`) copied into the repo so it can be edited — it is no longer consumed
from npm. `index.ts` and `core.ts` are upstream files with one addition, listed
below; everything else in them is unchanged.

## What is different from upstream 0.8.0

**OpenCode Go (`opencode-go`) support**, which upstream does not have.

| Piece | Where |
| --- | --- |
| `DEFAULT_OPENCODE_GO_USAGE_ENDPOINT`, `UsageEndpoints.opencodeGo`, `PI_OPENCODE_GO_USAGE_ENDPOINT` override | `core.ts` |
| `extractOpenCodeGoUsageFromPayload`, `fetchOpenCodeGoUsage` | `core.ts` |
| `"opencode-go"` in `ProviderKey`, `PiProviderId`, `PROVIDER_HOSTS`, `providerFromId`, `providerToPiProviderId`, `fetchAllUsages` | `core.ts` |
| The provider in `PROVIDERS`, its label, and its dispatch case | `index.ts` |
| `tests/opencode-go.test.ts` | new |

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

## Updating

Upstream is copied, not patched by script, so an update is: re-copy
`extensions/usage-bars/{index.ts,core.ts}` and `LICENSE` from the new version,
re-apply the OpenCode Go additions listed above, then run the tests. Keep
`from "./core.js"` in `index.ts`: Pi's bundler resolves that to the `.ts` source,
which is this repo's convention, and the published package uses a bare `./core`.

## Tests

```sh
cd agent/extensions/usage-bars && node --test tests/*.test.ts
```

`core.ts` has no sibling imports, so no resolver hook is needed.
