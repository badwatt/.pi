# envars

Applies environment variables from `settings.json` to `process.env` so extensions can be configured from the same file.

## Configuration

Add a top-level `env` object to `~/.pi/agent/settings.json`:

```json
{
  "env": {
    "PI_OLLAMA_WEB_TOOLS": "1"
  }
}
```

Values may be strings, numbers, or booleans; they are converted to strings. A leading `~` or `~/` in a string value expands to the user's home directory. `null`, arrays, and objects are ignored with a console warning.

## Behaviour and limits

- Only the user-level `settings.json` in the agent directory is read; project `.pi/settings.json` is ignored.
- Applied when the extension loads, so variables are visible to extensions loaded after it and to runtime code (HTTP requests, shell tool children).
- Pi reads its own startup variables (provider API keys, `PI_OFFLINE`, terminal detection, etc.) before any extension loads, so those still belong in the shell environment.
- Remote packages load after local extensions, but local extensions are loaded in discovery order: an extension that reads `process.env` at module top level may see the value only if it loads after this one. Runtime reads always see it.
- Removing a key from `env` takes effect on the next Pi restart, not `/reload`.

No commands — enable/disable like any other extension.

## Tests

```sh
node --test agent/extensions/envars/tests/env.test.ts
```
