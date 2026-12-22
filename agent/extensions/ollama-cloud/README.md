# ollama-cloud

Ollama Cloud for chat and decision models, from one extension and one credential. Usage/quota
bars live in the separate `usage` extension; web search and fetch come from `pi-web-access`.

Vendored from `pi-ollama-cloud` (MIT, LICENSE included) and merged with the former
decision-model extension, so `/login` lists **one** Ollama entry instead of two.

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

## Decision models are discovered, not named

There is no hardcoded decision-model list. `models.ts` asks Ollama's `/api/show` for
every model's capabilities and classifies by capability:

- `tools` without `decision` → a chat model;
- `decision` → a decision model served through `/v1/systemone`;
- a decision model that also reports `vision` → `input: ["text", "image"]` with
  `inputLimits.images.maxPerRequest: 4`.

Any decision model Ollama adds appears automatically; adding a new model never requires
touching this extension.

## Registration and refresh

On Pi 1.11+, decision models are first-class: a model declares `type: "classifier"`, its own
`api`, `input` and `inputLimits`, and the provider serves it through `classifiers[api]`
(or a provider-level `classify`). `models.json` supports `classifierModelOverrides` for
these entries, so users can tweak name, price, input or image limits without editing
this extension. The extension follows that contract:

- Every discovered decision model has `type: "classifier"`, `api: "ollama-system-one"`,
  `input: ["text"]` or `["text", "image"]`, and `inputLimits` when it accepts images.
- `classifyDecision` receives Pi's classifier context (`state`, `questions`, optional
  `images`) and sends Ollama's wire format: question type `bool` becomes `noul`, and
  images go in the top-level `images` array as raw base64.
  Ollama's cloud limit is 4 images per request (PNG/JPEG/WebP); an over-limit or
  unsupported image fails before any request is made. Answers are validated field by
  field (type, finite probabilities/confidence, bool `noul`) so a malformed response is
  reported as an error instead of producing undefined values.
- Pi's built-in `typesafe-system-one` client is deliberately not reused: it encodes
  images as data URLs or a TypeSafe assets map, and Ollama's `/v1/systemone` rejects
  both and expects raw base64.

`registerMergedProvider()` runs at load and again on `session_start`: it unregisters the
built-in and registers our own provider with the chat catalog plus every decision model.
`refreshModels` returns the live chat **and** decision catalog from one refresh, so a
refresh replaces the list with both kinds together. The full catalog is persisted, so the
restore phase has decision models immediately on later launches. `session_start` first
asks `ctx.modelRegistry.getModelsOfType("classifier", "ollama-cloud")`; when the persisted
catalog already supplies decision models it reuses them and skips the network, otherwise
`fetchDecisionModels` refreshes the decision catalogue in the background. `/api/show`
answers are cached in-process for 5 minutes (128 entries) and reused by both catalog
refresh and decision discovery; a forced catalog refresh bypasses the cache.

There is deliberately no provider-level `api`: it would apply to every model, including
the decision models, whose implementation is keyed by their own api id
(`ollama-system-one` → `.classifiers`).

## Files

| File | Origin |
| --- | --- |
| `index.ts` | `pi-ollama-cloud`'s `index.ts` + the decision classifier, merged into one registration |
| `models.ts`, `models.generated.ts`, `limits/pricing/reasoning.generated.ts` | copied; capability-based decision discovery added |
| `utils.ts`, `thinking-levels.ts` | copied; `getCloudApiKey`, `httpError` and `envInt` dropped with the web tools |
| `LICENSE` | MIT, from the package |

`config.ts`, `cache.ts` and `web-tools.ts` were removed: they existed only to register
`ollama_web_search` / `ollama_web_fetch` and their disk cache, both now handled by
`pi-web-access`. With them went `ollama-cloud.json` (`webTools`), the
`PI_OLLAMA_WEB_TOOLS` env var and the `/ollama-webtools` command.

Sibling imports use `./x.js` (this repo's convention; pi's bundler maps them to the
`.ts` source).

The former separate decision-model extension is gone: its classifier lives here now, and
`ollama-cloud-decisions` no longer exists as a provider id — chains that named it must use
`ollama-cloud/<decision-model-id>`.
