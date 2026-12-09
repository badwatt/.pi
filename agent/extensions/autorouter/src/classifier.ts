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
import { clip } from "./truncate.js";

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
  state: { prompt: string; conversation?: string };
  questions: {
    effort: { type: "choice"; instructions: string; criteria: Record<string, string> };
  };
}

/**
 * Build the effort context with an optional slice of the conversation.
 *
 * The classifier is asked about ONE message, but a reply like "now add the
 * test" or "yes, do it" means nothing on its own. The history is therefore a
 * bounded tail of what the user and the assistant already said, with the first
 * user message kept so the task is never lost to the window.
 */
export function buildEffortContext(prompt: string, conversation?: string): EffortContextLike {
  const history = conversation?.trim();
  return {
    state: { prompt: clip(prompt, 16_000), ...(history ? { conversation: clip(history, 4_000) } : {}) },
    questions: {
      effort: { type: "choice", instructions: EFFORT_INSTRUCTIONS, criteria: { ...EFFORT_CRITERIA } },
    },
  };
}

/**
 * Which way a turn starts when nobody answered the effort question.
 *
 * Two different situations hide behind the same `null`:
 *
 *   - No classifier is configured (`mode: "off"`, or an empty model list).
 *     That is the user's choice: planning every turn is the documented
 *     behaviour, so it stays.
 *   - A classifier IS configured but every endpoint failed or is cooling down.
 *     The choice was to classify, not to escalate: sending every task to the
 *     boss for the whole cooldown is the expensive direction, and it is exactly
 *     what a broken judge must not cause. The worker starts instead — the
 *     session's own executor, with failure review still behind it — and one
 *     notice says why the turn was not classified.
 */
export const effortWhenUnavailable = (configured: boolean): Effort => (configured ? "direct" : "plan");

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
