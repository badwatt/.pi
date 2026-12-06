/** Thinking-level choices and per-physical-model support rules (pure, no pi imports). */

import type { ThinkingLevel } from "./types.js";

export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export const isThinkingLevel = (value: unknown): value is ThinkingLevel =>
  typeof value === "string" && THINKING_LEVELS.includes(value as ThinkingLevel);

/** A missing reasoning flag means unknown support; false is explicit metadata. */
export const hasKnownReasoningMetadata = (model: { reasoning?: unknown } | null | undefined): boolean =>
  typeof model?.reasoning === "boolean";

/** A valid route override wins; absent/unsupported values preserve Pi's current behavior. */
export function effectiveThinkingLevel(
  inherited: unknown,
  configured: unknown,
  supported: readonly ThinkingLevel[] | null | undefined,
): unknown {
  return isThinkingLevel(configured) && supported?.includes(configured) ? configured : inherited;
}
