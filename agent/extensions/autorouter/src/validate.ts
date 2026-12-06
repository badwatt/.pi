/**
 * autorouter — configuration checks (pure, no pi imports).
 *
 * The boss/worker split is a property of the *role*, not of the model: if the
 * same model heads both chains, it writes code as the worker. That is a valid
 * configuration, but rarely the intended one, so it is reported rather than
 * forbidden — the user may want exactly that.
 */

import type { AutoConfig } from "./types.js";

/** `provider/model` keys present in BOTH chains, sorted and deduplicated. */
export function sharedModels(config: AutoConfig): string[] {
  const key = (ref: { provider: string; model: string }): string => `${ref.provider}/${ref.model}`;
  const worker = new Set((config.worker?.models ?? []).map(key));
  const shared = new Set((config.boss?.models ?? []).map(key).filter((k) => worker.has(k)));
  return [...shared].sort();
}

/**
 * Chain entries this session's catalog does not know, as `provider/model` keys.
 *
 * The `pi/defaultModel` alias is skipped: it is a setting, not a catalog entry,
 * and is expanded at resolution time. The alias literal is kept inline so this
 * leaf stays loadable under `node --test` (a value import of pi-default.js would
 * not resolve there).
 */
export function unresolvedModels(
  models: { provider: string; model: string }[] | undefined,
  find: ((provider: string, modelId: string) => unknown) | undefined,
): string[] {
  if (!find) return [];
  const out = new Set<string>();
  for (const ref of models ?? []) {
    if (ref.provider === "pi" && ref.model === "defaultModel") continue;
    let ok = false;
    try {
      ok = !!find(ref.provider, ref.model);
    } catch {
      ok = false;
    }
    if (!ok) out.add(`${ref.provider}/${ref.model}`);
  }
  return [...out].sort();
}
