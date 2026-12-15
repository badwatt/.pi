# ollama-cloud

Ollama Cloud for Chat and for decisions, from one extension and one credential: the chat
catalog and the Clef decision model. Usage/quota bars live in the separate `usage`
extension; web search and fetch come from `pi-web-access`.

Vendored from `pi-ollama-cloud` (MIT, LICENSE included) and merged with the former
`ollama-clef` extension, so `/login` lists **one** Ollama entry instead of two.

## Why the merge needed care

`ollama-cloud` is a **built-in** provider in pi. Three things were measured, and all
three had to line up before a decision model and the chat models could share one id:

| Attempt | Result |
| --- | --- |
| Classifier model inside the normal `registerProvider("ollama-cloud", …)` | dropped — the override path keeps the operations the built-in knows |
| A second `registerProvider` with the same id, classifier only | ignored — one registration per id, the second is lost |
| `unregisterProvider` + `registerProvider` at factory time | coalesced into the same override, still no classifier |
| `unregisterProvider` + `registerProvider` from `session_start` | **works**: chat and decision models under `ollama-cloud` |

The last line is what this extension does. The id stays `ollama-cloud`, so the stored
credential is unchanged — measured: `{configured: true, source: "environment"}` after
the re-registration, and `glm-5.4` still resolves.

## Decision models are a catalogue, not one id

`clef:27b` is not hardcoded. `models.ts` owns the family list that keeps decision models
out of the chat catalog (`EXCLUDED_CHAT_MODEL_FAMILIES`, today `clef` and `clef-flash`),
and `isDecisionModel` is the same list read the other way. `fetchDecisionModels` asks
`/v1/models` which of those families exist and builds a classifier model for each, so a
model Ollama ships tomorrow appears with **one addition to that family list** and nothing
else.

The family set is the single switch:

```ts
// models.ts
export const EXCLUDED_CHAT_MODEL_FAMILIES = new Set(["clef", "clef-flash"]);
```

Offline, or when the catalog cannot be read, a fallback keeps `clef:27b` working.

## Registration and refresh

`registerMergedProvider()` runs on `session_start`: it unregisters the built-in and
registers our own provider with the chat catalog plus every decision model.
`refreshModels` returns the live chat catalog **and re-appends the decision models**,
because a refresh replaces the list wholesale — without that, Clef disappeared the first
time the catalog refreshed.

The decision catalogue is deliberately not awaited there. It comes from the same
`/v1/models` list as the chat catalog but as its own round trip, and waiting for it put
that request on the startup path: measured **374 ms → 103 ms** for the whole extension
(`--mode rpc`, `get_state`, medians of 7). When `isStoredCatalogFresh` holds — the 4 h
cooldown `refreshOllamaCatalog` already applies to the chat catalog — `refreshModels`
returns the shipped `FALLBACK_DECISION_MODELS` instead, and the `session_start` handler
refines the catalogue in the background whenever Ollama lists more decision families.

There is deliberately no provider-level `api`: it would apply to every model, including
the decision models, whose implementation is keyed by their own api id
(`ollama-system-one` → `.classifiers`).

## Files

| File | Origin |
| --- | --- |
| `index.ts` | `pi-ollama-cloud`'s `index.ts` + the Clef classifier, merged into one registration |
| `models.ts`, `models.generated.ts`, `limits/pricing/reasoning.generated.ts` | copied; `isDecisionModel`/modelFamily added |
| `utils.ts`, `thinking-levels.ts` | copied; `getCloudApiKey`, `httpError` and `envInt` dropped with the web tools |
| `LICENSE` | MIT, from the package |

`config.ts`, `cache.ts` and `web-tools.ts` were removed: they existed only to register
`ollama_web_search` / `ollama_web_fetch` and their disk cache, both now handled by
`pi-web-access`. With them went `ollama-cloud.json` (`webTools`), the
`PI_OLLAMA_WEB_TOOLS` env var and the `/ollama-webtools` command.

Sibling imports use `./x.js` (this repo's convention; pi's bundler maps them to the
`.ts` source).

The former `agent/extensions/ollama-clef` is gone: its classifier lives here now, and
`ollama-cloud-decisions` no longer exists as a provider id — chains that named it must use
`ollama-cloud/clef:27b`.
