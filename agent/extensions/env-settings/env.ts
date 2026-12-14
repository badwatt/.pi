import { readFileSync } from "node:fs";

/** Copy scalar values (string, number, boolean) from the settings `env` object into `target`. */
export function applySettingsEnv(raw: unknown, target: NodeJS.ProcessEnv = process.env): void {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      console.warn(`[env-settings] ignoring env.${name}: expected a string, number, or boolean`);
      continue;
    }
    target[name] = String(value);
  }
}

/** Read the `env` object from settings.json; undefined on missing/invalid settings. */
export function readSettingsEnv(settingsPath: string): unknown {
  try {
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    return settings?.env;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[env-settings] failed to read ${settingsPath}: ${(err as Error).message}`);
    }
    return undefined;
  }
}
