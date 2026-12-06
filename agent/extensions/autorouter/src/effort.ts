/** Thinking-level choices and per-physical-model support rules (pure, no pi imports). */

import type { RegistryModel, ThinkingLevel } from "./types.js";

export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export const isThinkingLevel = (value: unknown): value is ThinkingLevel =>
  typeof value === "string" && THINKING_LEVELS.includes(value as ThinkingLevel);

/** Unknown models return null; known models expose only levels Pi can map. */
export function supportedThinkingLevels(model: RegistryModel | undefined): ThinkingLevel[] | null {
  if (!model || typeof model.reasoning !== "boolean") return null;
  if (!model.reasoning) return ["off"];
  return THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return typeof mapped === "string";
    return true;
  });
}

/** A valid route override wins; absent/unsupported values preserve Pi's current behavior. */
export function effectiveThinkingLevel(
  inherited: unknown,
  configured: unknown,
  model: RegistryModel,
): unknown {
  const supported = supportedThinkingLevels(model);
  return isThinkingLevel(configured) && supported?.includes(configured) ? configured : inherited;
}
