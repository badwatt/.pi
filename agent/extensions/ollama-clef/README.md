# ollama-clef

Registers Ollama Cloud's Clef decision model (`clef:27b`) as a Pi classifier under the `ollama-cloud-decisions` provider.

`pi-ollama-cloud` only registers chat models and deliberately excludes Clef, which Ollama serves through `/v1/systemone` instead of chat completions. Pi's built-in System One client is bound to built-in providers, so this extension implements the small `classify()` call itself.

- Auth: `OLLAMA_API_KEY` (same key as `pi-ollama-cloud`); no TypeSafe key.
- Usage: `/router config` → 🧭 Judge → 🧮 Decision model → `clef:27b [ollama-cloud-decisions]`. Also available to `codemode` via `models.getAvailableOfType("classifier")`.
- Text only. The model supports vision, but image input is not implemented here.
- Cost uses Ollama's published input price ($0.24/M tokens).
