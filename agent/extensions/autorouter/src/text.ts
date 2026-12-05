/**
 * autorouter — small text heuristics (leaf module, no imports).
 *
 * A leaf on purpose: any cross-module VALUE import would make this file fail to
 * load under `node --test`, which resolves `.js` specifiers literally (the
 * `.js` → `.ts` mapping is pi's loader, not node's).
 */

/**
 * Does this text read as the boss asking the user something?
 *
 * Used to keep the automatic handoff from hijacking a question: a boss waiting
 * for an answer must end the turn, not be "rescued" by sending its question to
 * the worker. Deliberately blunt — the last line containing a question mark —
 * because a false positive only asks the user to continue, while a false
 * negative answers a question the user never got to read.
 */
export function looksLikeQuestion(text: string): boolean {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return /[?？]/.test(lines.at(-1) ?? "");
}
