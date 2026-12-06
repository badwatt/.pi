/**
 * autorouter — the one decision-model transport.
 *
 * A decision call costs tokens on every turn, so it is bounded twice: a real
 * timeout (no per-protocol floor that outlives the configured value) and a
 * per-model cooldown, so a dead classifier is not re-asked on every question.
 * The three call sites (effort, needs_user, review) differ only in their context
 * and their mapper; the transport lives here once.
 *
 * Leaf by design: it value-imports nothing, so `node --test`, which resolves
 * `.js` specifiers literally, can load it.
 */

import type { ClassifierModel, ClassifierResultLike, ModelRegistryLike } from "./types.js";

/** Never wait less than this, even when the config asks for a shorter timeout. */
export const DECISION_TIMEOUT_FLOOR_MS = 2_000;

/** How long a classifier that threw or stopped badly is skipped. */
export const DECISION_COOLDOWN_MS = 120_000;

/** `provider/modelId` → epoch ms until which the classifier is skipped. */
export type DecisionCooldowns = Map<string, number>;

/**
 * Whether any decision model can be asked right now.
 *
 * `false` means the classifier is off, or every one of them is cooling down
 * after a failure. The caller should then use its deterministic policy instead
 * of reading "no answer" as "review everything": a classifier that is down for
 * two minutes must not send every clean task through the expensive model.
 */
export function decisionAvailable(
  endpoints: ClassifierModel[],
  cooldowns: DecisionCooldowns,
  now: number,
): boolean {
  return endpoints.some((model) => (cooldowns.get(`${model.provider}/${model.id}`) ?? 0) <= now);
}

export interface AskDecisionOptions {
  timeoutMs: number;
  cooldowns: DecisionCooldowns;
  now?: () => number;
  signal?: AbortSignal;
}

/**
 * Ask the decision models in order; never throws.
 *
 * `null` means "no usable answer", and the caller takes its safe default (plan /
 * user needed / review). A model that throws or returns a non-stop result is
 * skipped for `DECISION_COOLDOWN_MS`; a valid answer the mapper rejects is NOT
 * held against the model, because the model answered correctly.
 */
export async function askDecision<T>(
  registry: ModelRegistryLike | undefined,
  endpoints: ClassifierModel[],
  context: unknown,
  opts: AskDecisionOptions,
  map: (raw: ClassifierResultLike) => T | null,
): Promise<T | null> {
  if (!endpoints.length || typeof registry?.classify !== "function") return null;
  const now = opts.now ?? Date.now;
  for (const model of endpoints) {
    const key = `${model.provider}/${model.id}`;
    if ((opts.cooldowns.get(key) ?? 0) > now()) continue;
    const timeout = Math.max(opts.timeoutMs, DECISION_TIMEOUT_FLOOR_MS);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const raw = await registry.classify(model, context, {
        timeoutMs: timeout,
        maxRetries: 0,
        signal: opts.signal ?? controller.signal,
      });
      if (!raw || raw.stopReason !== "stop") {
        opts.cooldowns.set(key, now() + DECISION_COOLDOWN_MS);
        continue;
      }
      const mapped = map(raw);
      if (mapped !== null) return mapped;
    } catch {
      // A dead classifier is not a routing error: skip it for a while.
      opts.cooldowns.set(key, now() + DECISION_COOLDOWN_MS);
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}
