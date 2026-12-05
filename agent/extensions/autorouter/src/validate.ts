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
