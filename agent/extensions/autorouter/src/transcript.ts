/**
 * autorouter — readers for pi's message list (leaf module, no imports).
 *
 * A leaf on purpose: any cross-module VALUE import would make this file fail to
 * load under `node --test`, which resolves `.js` specifiers literally (the
 * `.js` → `.ts` mapping is pi's loader, not node's).
 */

/**
 * Text of the last assistant message, trimmed.
 *
 * Returns "" when there is no assistant message, when its content is empty or
 * whitespace, or when it carries only non-text blocks (a reasoning-only answer
 * with thinking hidden). Callers must treat "" as "the model said nothing":
 * that is what stops the router from handing a worker an empty plan.
 */
export function lastAssistantText(messages: unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; content?: unknown } | undefined;
    if (!m || typeof m !== "object" || m.role !== "assistant") continue;
    if (typeof m.content === "string") return m.content.trim();
    if (Array.isArray(m.content)) {
      return m.content
        .map((b) => (typeof (b as { text?: unknown })?.text === "string" ? (b as { text: string }).text : ""))
        .join("\n")
        .trim();
    }
    return "";
  }
  return "";
}

/**
 * The last assistant message, when it ended in a provider error.
 *
 * Only the FINAL assistant message counts: an earlier one succeeded, and its
 * success is not erased by a later failure.
 */
export function lastAssistantError(messages: unknown[]): { message: string } | null {
  const list: any[] = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (!m || typeof m !== "object" || m.role !== "assistant") continue;
    if (m.stopReason === "error" && typeof m.errorMessage === "string") {
      return { message: m.errorMessage };
    }
    return null;
  }
  return null;
}

/**
 * Whether the LAST assistant message ended because the run was aborted.
 *
 * Escape reaches `agent_end` as a normal end with no error, so without this the
 * router would review — or continue — work the user just cancelled.
 */
export function lastAssistantAborted(messages: unknown[]): boolean {
  const list: any[] = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (!m || typeof m !== "object" || m.role !== "assistant") continue;
    return m.stopReason === "aborted";
  }
  return false;
}
