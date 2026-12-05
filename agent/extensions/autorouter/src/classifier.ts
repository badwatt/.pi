/**
 * autorouter — effort classifier.
 *
 * One decision-model question per user turn: "can the worker take this now, or
 * does it need a plan first?". Keeping it to a single choice keeps the judge
 * cheap (it is called on every turn) and the mapping unambiguous.
 */

import type {
  ClassifierModel,
  ClassifierResultLike,
  Effort,
  ModelRef,
  ModelRegistryLike,
} from "./types.js";

export const EFFORT_QUESTION = "effort";

export const EFFORT_INSTRUCTIONS =
  "How should an assistant start on `prompt`? Choose `direct` when the task can be executed " +
  "immediately by one worker without deciding anything first. Choose `plan` when the work needs " +
  "design, decomposition, or a decision the requester has not made yet.";

export const EFFORT_CRITERIA = {
  direct: "Well-specified execution: fix, implement, refactor, test, document — the path is known.",
  plan: "Needs direction first: ambiguous scope, architecture, trade-offs, or several deliverables.",
} as const;

export interface EffortContextLike {
  state: { prompt: string };
  questions: {
    effort: { type: "choice"; instructions: string; criteria: Record<string, string> };
  };
}

export function buildEffortContext(prompt: string): EffortContextLike {
  return {
    state: { prompt: prompt.slice(0, 16_000) },
    questions: {
      effort: { type: "choice", instructions: EFFORT_INSTRUCTIONS, criteria: { ...EFFORT_CRITERIA } },
    },
  };
}

/**
 * Map an answer onto the router's verdict.
 *
 * Uncertainy plans: a boss turn is read-only and cheap, while a worker turn on
 * the wrong task burns the expensive model on a task that had no direction.
 */
export function mapEffort(
  raw: ClassifierResultLike | null | undefined,
  minConfidence: number,
): { effort: Effort; confidence?: number } | null {
  try {
    if (!raw || raw.stopReason !== "stop") return null;
    const answer = (raw.answers as Record<string, any>)?.[EFFORT_QUESTION];
    if (!answer || answer.type !== "choice") return null;
    const choice = typeof answer.choice === "string" ? answer.choice.toLowerCase() : null;
    if (choice !== "direct" && choice !== "plan") return null;
    const probabilities = answer.probabilities;
    const confidence =
      typeof probabilities?.[choice] === "number"
        ? probabilities[choice]
        : typeof answer.confidence === "number"
          ? answer.confidence
          : undefined;
    if (confidence !== undefined && confidence < minConfidence) {
      return { effort: "plan", ...(confidence !== undefined ? { confidence } : {}) };
    }
    return { effort: choice as Effort, ...(confidence !== undefined ? { confidence } : {}) };
  } catch {
    return null;
  }
}

/** Timeout floor per classifier protocol, measured on the shift-router work. */
export function classifierFloor(api: string | undefined): number {
  return api === "openai-decisions" ? 8_000 : 15_000;
}

/** Resolve the configured classifier refs against pi's decision catalog. */
export function resolveClassifiers(
  refs: ModelRef[] | undefined,
  registry: ModelRegistryLike | undefined,
): ClassifierModel[] {
  if (!refs?.length || !registry) return [];
  const catalog: ClassifierModel[] = (() => {
    try {
      return [...(registry.getModelsOfType?.("classifier") ?? [])];
    } catch {
      return [];
    }
  })();
  const out: ClassifierModel[] = [];
  for (const ref of [...refs].sort((a, b) => a.priority - b.priority)) {
    const hit = catalog.find((m) => m.provider === ref.provider && m.id === ref.model);
    if (hit) out.push(hit);
  }
  return out;
}

export interface ClassifyOptions {
  registry?: ModelRegistryLike;
  timeoutMs: number;
  minConfidence: number;
  verbose?: boolean;
  signal?: AbortSignal;
}

/**
 * Ask the decision model; never throws.
 *
 * Returns null when no classifier could answer — the caller plans by default,
 * which is the safe direction (cheap read-only turn, not a wasted worker run).
 */
export async function classifyEffort(
  prompt: string,
  endpoints: ClassifierModel[],
  opts: ClassifyOptions,
): Promise<{ effort: Effort; confidence?: number; via: "decision" | "fallback" }> {
  const { registry } = opts;
  if (!endpoints.length || typeof registry?.classify !== "function") {
    return { effort: "plan", via: "fallback" };
  }
  for (const model of endpoints) {
    const timeout = Math.max(opts.timeoutMs, classifierFloor(model.api));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const raw = await registry.classify(model, buildEffortContext(prompt), {
        timeoutMs: timeout,
        maxRetries: 0,
        signal: opts.signal ?? controller.signal,
      });
      const verdict = mapEffort(raw, opts.minConfidence);
      if (verdict) return { ...verdict, via: "decision" };
    } catch {
      // A dead classifier is not a routing error: try the next one, then plan.
    } finally {
      clearTimeout(timer);
    }
  }
  return { effort: "plan", via: "fallback" };
}
