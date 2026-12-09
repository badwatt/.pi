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
  /** Why the model was benched; `402` is never probed early. */
  code?: string;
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
/**
 * Rungs a rate limit skips before its first cooldown: BASE * 4^2 = 16 min.
 *
 * A 5xx is a server blip and may be gone in a minute, so it starts at the
 * bottom of the ladder. A 429 is a client-side window (requests per minute,
 * tokens per day, plan quota) that outlives one; probing it after a minute
 * only spends a request to be told the same thing again.
 */
export const RATE_COOLDOWN_START_RUNG = 2;

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const isThinkingLevel = (value: unknown): boolean => typeof value === "string" && THINKING_LEVELS.has(value);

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
  if (code === "402") {
    // A billing wall does not clear on a timer; hold the whole horizon.
    cooldowns.set(key, { until: now + billingMs, attempts, code });
    return;
  }
  // A rate limit skips the first rungs; anything else starts at the bottom.
  const rung = attempts - 1 + (code === "429" ? RATE_COOLDOWN_START_RUNG : 0);
  const backoff = Math.min(COOLDOWN_BASE_MS * 4 ** rung, COOLDOWN_MAX_MS);
  cooldowns.set(key, { until: now + backoff, attempts, ...(code ? { code } : {}) });
}

/**
 * Un-bench a model that answered, and report whether it was benched at all.
 *
 * A cooldown is a guess about the future; a successful response is evidence
 * about it. Without this a model stayed out of the rotation for the rest of
 * its backoff (up to 6 hours) after one transient failure.
 */
export function clearFailure(cooldowns: Cooldowns, provider: string, model: string): boolean {
  return cooldowns.delete(modelKey(provider, model));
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
  const status = text.match(/(?:error|http|status|code)[^\n]{0,12}\b(429|402|50[0-9]|51[0-9]|52[0-9])\b/i) ??
    // The other way round: `<code> status code (no body)`, which is how pi
    // reports a provider error whose response had no body. That form was not
    // recognised, so a bare 429 never failed over and pi spent all three of its
    // retries on the same dead model.
    text.match(/\b(429|402|50[0-9]|51[0-9]|52[0-9])[ -]?status\s+code\b/i);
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

/**
 * The code worth failing over on for an automatic retry, or null.
 *
 * A context overflow is not a model fault: pi's own compact-and-retry keeps the
 * model, so it must never bench anything. `unsupported_model` is left to the
 * ordinary review path rather than being read as a rate/credit wall.
 */
export function retryFailoverCode(message: string | undefined | null): string | null {
  if (isContextOverflow(message)) return null;
  const code = detectFailoverError(message);
  if (code === "402" || code === "429") return code;
  return code !== null && /^5\d\d$/.test(code) ? code : null;
}

/**
 * Smallest output limit worth sending. Below this the cap is abandoned and
 * pi's own compaction is left to deal with the window: a trimmed-to-nothing
 * response is less useful than an honest "session too long".
 */
export const OUTPUT_FLOOR_TOKENS = 1024;

/** The two field names a provider payload can carry an output limit in. */
const OUTPUT_FIELDS = ["max_tokens", "max_completion_tokens"] as const;

export interface CapOptions {
  contextWindow?: number;
  estimatedInput?: number;
  /** Headroom kept for the estimate being low. 0 disables the cap. */
  margin?: number;
  floor?: number;
}

const isPositive = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

/**
 * Trim the request's output limit so input plus output fit the window.
 *
 * Pi sends `min(model maxTokens, window - its own estimate)` with no slack: an
 * under-estimate (an image the provider expands, a tokenizer difference) makes
 * the provider reject the whole request with `context_length_exceeded`. The
 * router keeps a margin here instead of letting that happen.
 *
 * Returns the payload unchanged when it cannot or should not act: no limit
 * field, no usable window or estimate, a margin of 0, a cap below `floor` (then
 * pi's compaction owns the window), or nothing to gain. Never increases a
 * limit.
 */
export function capOutputTokens<T extends Record<string, unknown>>(payload: T, options: CapOptions): T {
  const { contextWindow, estimatedInput, margin = 0, floor = 0 } = options;
  if (!isPositive(contextWindow) || !isPositive(estimatedInput)) return payload;
  if (!isPositive(margin)) return payload;

  const field = OUTPUT_FIELDS.find((name) => isPositive(payload[name]));
  if (!field) return payload;

  const current = payload[field] as number;
  const available = contextWindow - estimatedInput - margin;
  // Nothing usable left: pi's compaction must cut the session, not the answer.
  if (available < floor) return payload;

  const cap = Math.min(current, available);
  if (cap >= current) return payload;
  return { ...payload, [field]: Math.floor(cap) };
}

export interface ChainDeps {
  /** pi's registry: a model missing here cannot be switched to. */
  find?: (provider: string, modelId: string) => unknown;
  cooldowns?: Cooldowns;
  /**
   * Models dropped for the rest of the session after failing a failover.
   *
   * A cooldown is a guess that expires; this is a decision that does not. It
   * keeps the router on the model that works instead of going back to the head of
   * the chain every time a backoff runs out. Only `nextToRecover` may reach a
   * dropped model, and only when nothing else is usable.
   */
  discarded?: ReadonlySet<string>;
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
    if (deps.discarded?.has(key)) continue;
    if (isCooling(deps.cooldowns, ref.provider, ref.model, deps.now)) continue;
    try {
      if (deps.find(ref.provider, ref.model)) {
        out.push({
          provider: ref.provider,
          modelId: ref.model,
          ...(isThinkingLevel(ref.thinkingLevel) ? { thinkingLevel: ref.thinkingLevel } : {}),
        });
      }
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

/**
 * The cooling model that recovers soonest — the one worth asking when a role
 * would otherwise have nothing to run on.
 *
 * A cooldown is a prediction, not a fact: a transient 429 can clear long before
 * its 16-minute rung, and refusing to work for the rest of it is worse than one
 * request that would prove it. This is not background probing — it only runs
 * when every entry of the chain is benched and the alternative is not working at
 * all, and a 2xx clears the bench through `clearFailure`.
 *
 * The billing wall (402) is never probed: an empty account does not refill
 * because someone asked again. The `skip` model is excluded too, so a request
 * that just failed is not retried as its own probe.
 */
export function nextToRecover(models: ModelRef[] | undefined, deps: ChainDeps): RoleModel | null {
  if (!models?.length || !deps.find) return null;
  // A dropped model is still probed here: this runs only when no usable entry is
  // left, and one request that might recover beats refusing to work at all.
  let best: { ref: ModelRef; until: number } | null = null;
  for (const ref of models) {
    if (!ref?.provider || !ref?.model) continue;
    const key = modelKey(ref.provider, ref.model);
    if (deps.skip === key) continue;
    const entry = deps.cooldowns?.get(key);
    // A dropped model may have no cooldown left: the probe that reached it got a
    // 2xx and cleared the bench, while the drop stands. Without this the role has
    // no reachable model at all and the task stalls in the phase that needs it.
    const dropped = deps.discarded?.has(key) === true;
    if (!entry && !dropped) continue;
    if (entry?.code === "402") continue;
    const until = entry ? entry.until : deps.now;
    if (!best || until < best.until) best = { ref, until };
  }
  if (!best) return null;
  try {
    if (!deps.find(best.ref.provider, best.ref.model)) return null;
  } catch {
    return null;
  }
  return {
    provider: best.ref.provider,
    modelId: best.ref.model,
    ...(isThinkingLevel(best.ref.thinkingLevel) ? { thinkingLevel: best.ref.thinkingLevel } : {}),
  };
}

/** Next usable model after \`failed\`, using the same chain. */
export function nextInChain(
  models: ModelRef[] | undefined,
  failed: string,
  deps: ChainDeps,
): RoleModel | null {
  return firstInChain(models, { ...deps, skip: failed });
}

export type DeadEndReason = "single" | "billing" | "cooling" | "uncatalogued" | "discarded";

export interface DeadEnd {
  reason: DeadEndReason;
  /** One sentence: what is missing, and what would fix it. */
  text: string;
}

const refLabel = (ref: ModelRef): string => `${ref.provider}/${ref.model}`;

/**
 * Why a role has nowhere to fail over to, or null when it has somewhere.
 *
 * `nextInChain` returning null used to end the task with the provider's raw
 * error and nothing else, which reads as "the router gave up" when the usual
 * cause is a chain with a single entry: the model is benched and there is
 * literally no second model to ask. The reasons are kept apart because the fix
 * differs — add a model, top up a balance, wait out a window, fix an alias.
 *
 * Whether there is anywhere to go is answered by `resolveChain` itself, so this
 * cannot drift from what failover would actually do.
 */
export function explainDeadEnd(
  models: ModelRef[] | undefined,
  failed: string,
  role: string,
  deps: ChainDeps,
): DeadEnd | null {
  // Without a registry nothing can be said about usability; do not guess.
  if (!deps.find) return null;
  if (resolveChain(models, { ...deps, skip: failed }).length > 0) return null;

  const others = (models ?? []).filter(
    (ref) => ref?.provider && ref?.model && modelKey(ref.provider, ref.model) !== failed,
  );
  if (others.length === 0) {
    return {
      reason: "single",
      text: `no other model is in the ${role} chain — add one with /autorouter ${role}`,
    };
  }

  // A drop is permanent for the session, so it outranks any clock: `markFailed`
  // always sets a cooldown next to the drop, and describing that as "recovers in N
  // min" promises a return that will not happen.
  const dropped = others.filter((ref) => deps.discarded?.has(modelKey(ref.provider, ref.model)));
  const live = others.filter((ref) => !deps.discarded?.has(modelKey(ref.provider, ref.model)));
  if (live.length === 0) {
    return {
      reason: "discarded",
      text: `the other ${role} model(s) were dropped after failing this session: ${dropped
        .map(refLabel)
        .join(", ")} — /autorouter reset brings them back`,
    };
  }

  const cooling = live
    .map((ref) => ({ ref, entry: deps.cooldowns?.get(modelKey(ref.provider, ref.model)) }))
    .filter((item): item is { ref: ModelRef; entry: CooldownEntry } =>
      !!item.entry && item.entry.until > deps.now,
    );

  const billing = cooling.filter((item) => item.entry.code === "402");
  if (billing.length > 0) {
    return {
      reason: "billing",
      text: `the other ${role} model(s) are out of credit (402): ${billing
        .map((item) => refLabel(item.ref))
        .join(", ")}`,
    };
  }
  if (cooling.length > 0) {
    const soonest = cooling.reduce((a, b) => (b.entry.until < a.entry.until ? b : a));
    const minutes = Math.max(1, Math.ceil((soonest.entry.until - deps.now) / 60_000));
    return {
      reason: "cooling",
      text: `every other ${role} model is cooling down — ${refLabel(soonest.ref)} recovers in ${minutes} min`,
    };
  }
  return {
    reason: "uncatalogued",
    text: `the other ${role} chain entries are not in pi's model catalog: ${live
      .map(refLabel)
      .join(", ")}`,
  };
}
