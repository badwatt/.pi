/** Pi host adapter for the canonical thinking-level support function. */

import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { hasKnownReasoningMetadata, isThinkingLevel } from "./effort.js";
import type { RegistryModel, ThinkingLevel } from "./types.js";

export function piThinkingLevels(model: RegistryModel | undefined): ThinkingLevel[] | undefined {
  if (!model || !hasKnownReasoningMetadata(model)) return undefined;
  try {
    return getSupportedThinkingLevels(
      model as Parameters<typeof getSupportedThinkingLevels>[0],
    ).filter(isThinkingLevel);
  } catch {
    return undefined;
  }
}
