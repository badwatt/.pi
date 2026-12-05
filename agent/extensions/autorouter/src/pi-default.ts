/**
 * autorouter — the `pi/defaultModel` alias.
 *
 * Pi's `settings.json` names a startup model (`defaultProvider`/`defaultModel`),
 * but those keys are a *setting*, not catalog entries: the model registry has
 * nothing called `defaultModel`, so a chain entry naming it would resolve to
 * nothing and be dropped in silence.
 *
 * The alias is therefore expanded at resolution time against whatever the
 * settings file says right then. Dynamic on purpose: changing the default in
 * pi keeps the chain following it, with no router edit.
 */

import type { ModelRef } from "./types.js";

export const PI_DEFAULT = { provider: "pi", model: "defaultModel" } as const;

/** The model pi starts with, as read from `settings.json`. */
export interface PiDefaults {
  provider: string;
  model: string;
}

/** Whether a chain entry is the alias rather than a real `provider/model`. */
export const isPiDefault = (ref: { provider: string; model: string }): boolean =>
  ref.provider === PI_DEFAULT.provider && ref.model === PI_DEFAULT.model;

/**
 * Replace the alias with the configured default model.
 *
 * An unresolvable alias (`defaults` null) is DROPPED, not kept and not turned
 * into a guess: the chain must continue with its other entries. Priorities are
 * left alone — the caller sorts by them, so a dropped entry simply disappears
 * from the order.
 *
 * Duplicates collapse onto the first occurrence, which is what a chain means:
 * naming the same model twice would otherwise spend a retry on it.
 */
export function expandPiDefault(refs: ModelRef[] | undefined, defaults: PiDefaults | null): ModelRef[] {
  if (!refs?.length) return [];
  const seen = new Set<string>();
  const out: ModelRef[] = [];
  for (const ref of refs) {
    const resolved: ModelRef | null = isPiDefault(ref)
      ? defaults
        ? { provider: defaults.provider, model: defaults.model, priority: ref.priority }
        : null
      : ref;
    if (!resolved) continue;
    const key = `${resolved.provider}/${resolved.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}
