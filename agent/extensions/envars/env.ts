import { readFileSync } from "node:fs";
import { homedir } from "node:os";

/** Expand a leading `~` or `~/` to the user's home directory. */
export function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return homedir() + value.slice(1);
  return value;
}

/** Copy scalar values (string, number, boolean) from the settings `env` object into `target`. */
export function applySettingsEnv(raw: unknown, target: NodeJS.ProcessEnv = process.env): void {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      console.warn(`[envars] ignoring env.${name}: expected a string, number, or boolean`);
      continue;
    }
    target[name] = expandHome(String(value));
  }
}

/** Read the `env` object from settings.json; undefined on missing/invalid settings. */
export function readSettingsEnv(settingsPath: string): unknown {
  try {
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    return settings?.env;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[envars] failed to read ${settingsPath}: ${(err as Error).message}`);
    }
    return undefined;
  }
}
