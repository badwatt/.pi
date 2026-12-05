/**
 * autorouter — configuration.
 *
 * Layering mirrors the rest of the repo: built-in defaults ← user file ←
 * project file, deep-merged with arrays replaced. Paths honour
 * PI_CODING_AGENT_DIR so a test (or a second profile) never touches the real
 * config.
 */

import { readFile, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { AutoConfig } from "./types.js";

export const AUTOROUTER_CONFIG = "autorouter.json";

export const PI_AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");

export const DEFAULT_CONFIG: AutoConfig = {
  enabled: true,
  boss: { models: [] },
  worker: { models: [] },
  routing: {
    classifier: { mode: "decision", models: [], timeoutMs: 5_000 },
    minConfidence: 0.5,
    maxRounds: 2,
  },
  ux: { statusBar: true, toast: true, log: false },
};

export const userConfigPath = (): string => join(PI_AGENT_DIR, AUTOROUTER_CONFIG);
export const projectConfigPath = (cwd: string): string => resolve(cwd, ".pi", AUTOROUTER_CONFIG);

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

async function readPartial(path: string): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf-8"));
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

export interface LoadedConfig {
  config: AutoConfig;
  /** Which layer is authoritative for saves. */
  source: "user" | "project";
  path: string;
}

export async function loadConfig(cwd: string): Promise<LoadedConfig> {
  const merged = JSON.parse(JSON.stringify(DEFAULT_CONFIG)) as Record<string, unknown>;
  const userPath = userConfigPath();
  const projectPath = projectConfigPath(cwd);
  deepMerge(merged, await readPartial(userPath));
  const project = await readPartial(projectPath);
  deepMerge(merged, project);
  const hasProject = Object.keys(project).length > 0;
  return {
    config: merged as unknown as AutoConfig,
    source: hasProject ? "project" : "user",
    path: hasProject ? projectPath : userPath,
  };
}

/** Persist the whole config snapshot to its authoritative layer. */
export async function saveConfig(config: AutoConfig, path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
}
