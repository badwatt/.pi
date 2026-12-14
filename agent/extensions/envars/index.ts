/**
 * envars — apply environment variables from settings.json.
 *
 * Configure in settings.json:
 *   "env": { "PI_OLLAMA_WEB_TOOLS": "1" }
 *
 * Values may be strings, numbers, or booleans; other JSON types are ignored with a warning.
 * A leading `~` or `~/` in a string value expands to the user's home directory.
 * Applied during extension load, so variables are visible to extensions
 * loaded after this one and to code that reads process.env at runtime.
 * Pi core startup variables (provider API keys, PI_OFFLINE, ...) are read
 * before extensions load, so those still belong in the shell environment.
 * Removed keys stay in the process environment until Pi restarts.
 */
import { getAgentDir, type ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { join } from "node:path";
import { applySettingsEnv, readSettingsEnv } from "./env.js";

export default function (_pi: ExtensionAPI): void {
  applySettingsEnv(readSettingsEnv(join(getAgentDir(), "settings.json")));
}
