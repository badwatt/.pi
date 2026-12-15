/**
 * autorouter — configuration.
 *
 * Layering: built-in defaults ← user file ← project file, deep-merged with
 * arrays replaced (project wins on conflict).
 *
 *   - user file:    `~/.cache/.pi/autorouter/config.json` ($XDG_CACHE_HOME honoured)
 *   - project file: `<cwd>/.pi/autorouter.json`
 *
 * The pre-change location (`<agent dir>/autorouter.json`) is still READ when the
 * new user file is absent, so an existing config keeps working; the next save
 * writes the new path. `PI_CODING_AGENT_DIR` is honoured so a test (or a second
 * profile) never touches the real config.
 */

import { readFile, mkdir, writeFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { AutoConfig } from "./types.js";
import type { PiDefaults } from "./pi-default.js";

export const AUTOROUTER_CONFIG = "autorouter.json";

export const PI_AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");

/** Cache root: XDG when set, else the conventional ~/.cache. */
const CACHE_HOME = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");

/** Where autorouter keeps its own files. */
export const AUTOROUTER_DIR = join(CACHE_HOME, ".pi", "autorouter");

export const DEFAULT_CONFIG: AutoConfig = {
  enabled: false,
  boss: { models: [] },
  worker: { models: [] },
  routing: {
    classifier: { mode: "decision", models: [], timeoutMs: 5_000 },
    minConfidence: 0.5,
    maxRounds: 2,
    // A cheap worker must not outsource its thinking: two questions per task,
    // after which it decides on its own.
    maxAskBoss: 2,
    // Reviewing complex tasks is the default; the simple-task file threshold
    // stays off until asked for.
    review: { onComplex: true, simpleMinFiles: 0, confidence: 0.7 },
    // pi sends max_tokens = window - its own input estimate with no slack; an
    // under-estimate (an expanded image) overruns the window. Keep 64k back.
    outputMarginTokens: 65_536,
  },
  ux: { statusBar: true, toast: true, log: false },
};

export const userConfigPath = (): string => join(AUTOROUTER_DIR, "config.json");
export const projectConfigPath = (cwd: string): string => resolve(cwd, ".pi", AUTOROUTER_CONFIG);

/** Pre-change user config location, read-only fallback. */
export const legacyUserConfigPath = (): string => join(PI_AGENT_DIR, AUTOROUTER_CONFIG);

/** Where the pre-task model is parked so a restart mid-task cannot lose it. */
export const statePath = (): string => join(AUTOROUTER_DIR, "state.json");

/** Pre-change parked-model location, read-only fallback. */
export const legacyStatePath = (): string => join(PI_AGENT_DIR, "autorouter-state.json");

export interface SavedUserModel {
  provider: string;
  modelId: string;
  at: number;
}

/**
 * Park the user's own model before autorouter switches it.
 *
 * Best-effort on purpose: a session that cannot write this file is still a
 * working session, it just loses the model on a restart. The cache directory
 * may not exist on a fresh machine, so it is created first.
 */
export async function saveUserModel(model: { provider: string; modelId: string }): Promise<void> {
  try {
    await mkdir(AUTOROUTER_DIR, { recursive: true });
    await writeFile(statePath(), `${JSON.stringify({ ...model, at: Date.now() })}\n`, "utf-8");
  } catch {
    /* best-effort */
  }
}

/**
 * Read the parked model and delete it — the file must never outlive one task,
 * or a stale entry would override `ctx.model` on every later session.
 *
 * Both the current and the pre-change locations are consumed, so a task parked
 * before the move is not left behind as a stale override.
 *
 * Returns null when the entry is malformed or older than `maxAgeMs` (a restart
 * the next morning should not resurrect yesterday's worker).
 */
export async function takeUserModel(
  maxAgeMs = 6 * 60 * 60_000,
): Promise<{ provider: string; modelId: string } | null> {
  const current = statePath();
  const legacy = legacyStatePath();
  const raw = (await readFile(current, "utf-8").catch(() => null)) ??
    (await readFile(legacy, "utf-8").catch(() => null));
  await rm(current, { force: true }).catch(() => undefined);
  await rm(legacy, { force: true }).catch(() => undefined);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SavedUserModel>;
    if (typeof parsed?.provider !== "string" || typeof parsed?.modelId !== "string") return null;
    if (typeof parsed?.at !== "number" || Date.now() - parsed.at > maxAgeMs) return null;
    return { provider: parsed.provider, modelId: parsed.modelId };
  } catch {
    return null;
  }
}

/**
 * Forget the parked model.
 *
 * Called when a task finishes cleanly: the file exists to survive an
 * interruption, and leaving it behind after a normal end would keep pointing a
 * later session at a model nobody was using.
 */
export async function clearUserModel(): Promise<void> {
  await rm(statePath(), { force: true }).catch(() => undefined);
  await rm(legacyStatePath(), { force: true }).catch(() => undefined);
}

/** Deep merge: plain objects merge, arrays and scalars replace. */
function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const current = target[key];
    if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      current !== null &&
      typeof current === "object" &&
      !Array.isArray(current)
    ) {
      deepMerge(current as Record<string, unknown>, value as Record<string, unknown>);
    } else {
      target[key] = value;
    }
  }
}

/** Parsed JSON object, or null when the file is missing or unparseable. */
async function readOptional(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf-8"));
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

async function readPartial(path: string): Promise<Record<string, unknown>> {
  return (await readOptional(path)) ?? {};
}

/**
 * pi's startup model, or null.
 *
 * Best-effort and read-only: `settings.json` belongs to pi, and autorouter only
 * needs to know which model a `pi/defaultModel` entry means. Both fields must be
 * present and non-empty — a half-configured default is not a model.
 */
export async function readPiDefaults(): Promise<PiDefaults | null> {
  const settings = await readOptional(join(PI_AGENT_DIR, "settings.json"));
  if (!settings) return null;
  const provider = settings["defaultProvider"];
  const model = settings["defaultModel"];
  if (typeof provider !== "string" || provider.length === 0) return null;
  if (typeof model !== "string" || model.length === 0) return null;
  return { provider, model };
}

export interface LoadedConfig {
  config: AutoConfig;
  /** Which layer is authoritative for saves. */
  source: "user" | "project";
  path: string;
  /** pi's configured startup model, for the `pi/defaultModel` alias. */
  piDefaults: PiDefaults | null;
}

export async function loadConfig(cwd: string): Promise<LoadedConfig> {
  const merged = JSON.parse(JSON.stringify(DEFAULT_CONFIG)) as Record<string, unknown>;
  const userPath = userConfigPath();
  const projectPath = projectConfigPath(cwd);
  // The legacy user file is a fallback only: as soon as anything is saved, the
  // new path exists and wins.
  const user =
    (await readOptional(userPath)) ?? (await readOptional(legacyUserConfigPath())) ?? {};
  deepMerge(merged, user);
  const project = await readPartial(projectPath);
  deepMerge(merged, project);
  const hasProject = Object.keys(project).length > 0;
  return {
    config: merged as unknown as AutoConfig,
    source: hasProject ? "project" : "user",
    // Always the NEW user path: the next save migrates the config there.
    path: hasProject ? projectPath : userPath,
    piDefaults: await readPiDefaults(),
  };
}

/** Persist the whole config snapshot to its authoritative layer. */
export async function saveConfig(config: AutoConfig, path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
}
