/**
 * autorouter — chains, cooldowns and failover signatures.
 *
 * A role owns an ordered chain. Resolution walks it by priority, skipping
 * models that are cooling down after a credit/rate failure. Everything here is
 * pure so the policy is testable without a host.
 */

import type { ModelRef, RoleModel } from "./types.js";

export interface CooldownEntry {
  until: number;
  attempts: number;
}

export type Cooldowns = Map<string, CooldownEntry>;

/** Base backoff for a 5xx-style failure, doubling-safe via the 4x ladder. */
export const COOLDOWN_BASE_MS = 60_000;
/** Hard cap: 6 hours covers coding-plan rate windows. */
export const COOLDOWN_MAX_MS = 6 * 60 * 60_000;
/**
 * Credit exhaustion (402) is not a rate window: the account stays empty until
 * someone tops it up, so hold the model for the whole horizon instead of
 * probing it every few minutes.
 */
export const BILLING_COOLDOWN_MS = COOLDOWN_MAX_MS;

export const modelKey = (provider: string, model: string): string => `${provider}/${model}`;

export function isCooling(
  cooldowns: Cooldowns | undefined,
  provider: string,
  model: string,
  now: number,
): boolean {
  const entry = cooldowns?.get(modelKey(provider, model));
  return !!entry && entry.until > now;
}

export function markFailed(
  cooldowns: Cooldowns,
  provider: string,
  model: string,
  now: number,
  code?: string,
  billingMs: number = BILLING_COOLDOWN_MS,
): void {
  const key = modelKey(provider, model);
  const attempts = (cooldowns.get(key)?.attempts ?? 0) + 1;
  const isBilling = code === "402";
  const backoff = isBilling
    ? billingMs
    : Math.min(COOLDOWN_BASE_MS * 4 ** (attempts - 1), COOLDOWN_MAX_MS);
  cooldowns.set(key, { until: now + backoff, attempts });
}

export function clearFailure(cooldowns: Cooldowns, provider: string, model: string): void {
  cooldowns.delete(modelKey(provider, model));
}

/**
 * Failover-worthy signatures. Kept deliberately narrow: a network blip or a
 * bad response is not a reason to bench a model, and benching costs a session
 * one of its best workers.
 */
export function detectFailoverError(message: string | undefined | null): string | null {
  if (!message) return null;
  const text = message.trim();
  if (!text) return null;
  if (/insufficient[_ -]?balance|余额不足/i.test(text)) return "402";
  if (
    /rate[_ -]?limit|usage[_ -]?limit|too many requests|quota|token\s*plan|rate_limit_error/i.test(text)
  ) {
    return "429";
  }
  if (/unsupported[_ -]?model|model[_ -]?not[_ -]?found/i.test(text)) return "unsupported_model";
  const status = text.match(/(?:error|http|status|code)[^\n]{0,12}\b(429|402|50[0-9]|51[0-9]|52[0-9])\b/i);
  return status ? status[1]! : null;
}

/**
 * The request no longer fits the model's window.
 *
 * Not the model's fault — benching it would be wrong, and no fallback model is
 * guaranteed to help — so the caller never cools anything down. It is an
 * interruption, not a completion: Pi owns the recovery (its own compact-and-retry
 * runs after the low-level run ends), so the caller only reports it.
 */
export function isContextOverflow(message: string | undefined | null): boolean {
  if (!message) return false;
  return /context[_ -]?length|context_length_exceeded|maximum context|too many tokens/i.test(message);
}

export interface ChainDeps {
  /** pi's registry: a model missing here cannot be switched to. */
  find?: (provider: string, modelId: string) => unknown;
  cooldowns?: Cooldowns;
  now: number;
  /** Skip one model, e.g. the one that just failed. */
  skip?: string;
}

/** Every usable model of a chain, in priority order. */
export function resolveChain(models: ModelRef[] | undefined, deps: ChainDeps): RoleModel[] {
  if (!models?.length || !deps.find) return [];
  const sorted = [...models].sort((a, b) => a.priority - b.priority);
  const out: RoleModel[] = [];
  for (const ref of sorted) {
    if (!ref?.provider || !ref?.model) continue;
    const key = modelKey(ref.provider, ref.model);
    if (deps.skip === key) continue;
    if (isCooling(deps.cooldowns, ref.provider, ref.model, deps.now)) continue;
    try {
      if (deps.find(ref.provider, ref.model)) out.push({ provider: ref.provider, modelId: ref.model });
    } catch {
      // A throwing registry must not take the chain down; try the next one.
    }
  }
  return out;
}

/** The head of the chain, or null when nothing is usable. */
export function firstInChain(models: ModelRef[] | undefined, deps: ChainDeps): RoleModel | null {
  return resolveChain(models, deps)[0] ?? null;
}

/** Next usable model after \`failed\`, using the same chain. */
export function nextInChain(
  models: ModelRef[] | undefined,
  failed: string,
  deps: ChainDeps,
): RoleModel | null {
  return firstInChain(models, { ...deps, skip: failed });
}
