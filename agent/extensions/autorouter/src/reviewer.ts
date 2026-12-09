/**
 * autorouter — which model takes a review turn (pure, no pi imports).
 *
 * The boss plans. Reviewing is a different job: it reads a diff and judges it,
 * which a cheaper model can do as well, so an optional `reviewer` chain lets a
 * user plan on an expensive model and review on a cheap one.
 *
 * Two rules keep that honest:
 *
 *   - No `reviewer` configured means the boss reviews. Nothing changes for an
 *     existing config.
 *   - A `reviewer` that IS configured but gives nothing usable does not fall
 *     back to the boss and does not produce a verdict. Silently reviewing on the
 *     model the user just excluded would defeat the point of configuring one,
 *     and inventing an approval is worse than saying the review did not happen.
 */

import type { RoleModel } from "./types.js";

/** Resolves one role against its chain; `null` when nothing in it is usable. */
export type RoleResolver = (role: "boss" | "reviewer", skip?: string) => RoleModel | null;

export interface ReviewerChoice {
  /** The model to run the review on; null when a configured reviewer is unusable. */
  model: RoleModel | null;
  /** True when the user configured a `reviewer` chain at all. */
  configured: boolean;
}

interface ReviewerConfig {
  reviewer?: { models?: unknown } | undefined;
}

const hasReviewerModels = (config: ReviewerConfig): boolean => {
  const models = config?.reviewer?.models;
  return Array.isArray(models) && models.length > 0;
};

/**
 * Pick the model for a review turn.
 *
 * `configured: true` with `model: null` is the case the caller must handle by
 * skipping the review: a chain was asked for and nothing in it can answer.
 */
export function pickReviewer(config: ReviewerConfig, resolve: RoleResolver, skip?: string): ReviewerChoice {
  if (!hasReviewerModels(config)) return { model: resolve("boss", skip), configured: false };
  return { model: resolve("reviewer", skip), configured: true };
}
