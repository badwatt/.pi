# extension-settings

Shared utility module for persisting extension state in `settings.json` under the `extensionSettings` key.

Other extensions import `getExtSetting` / `setExtSetting` instead of reading/writing `settings.json` directly.

## API

```ts
import {
  getExtSetting,
  getExtSettingValidated,
  setExtSetting,
  loadExtSettings,
  saveExtSettings,
} from "../extension-settings/index.js";

// Get a single value (with default)
const level = getExtSetting<string>("caveman", "off");

// Validate the stored value before using it (an invalid type falls back)
const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
const enabled = getExtSettingValidated("notifications", true, isBoolean);

// Set a single value (reads fresh, merges, writes atomically via temp file + rename)
setExtSetting("caveman", "ultra");

// Load all extension settings at once
const ext = loadExtSettings(); // → ExtSettings

// Save all extension settings at once
saveExtSettings(ext);
```

Validation lives with each extension because every setting has its own schema; extensions that
store a primitive under a key use `getExtSettingValidated` so a hand-edited wrong type falls back
to the default instead of leaking into runtime code. Object-shaped settings (for example
`pierre-diffs`) keep their own normalizer.

## Resulting `settings.json` structure

```json
{
  "extensionSettings": {
    "safeGuard": false,
    "caveman": "ultra",
    "notifications": true
  }
}
```

No commands — this is a shared utility module, not an active extension. Registers a no-op factory function.