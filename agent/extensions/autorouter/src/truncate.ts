/**
 * autorouter — disclose every cut.
 *
 * A model that receives a silently shortened prompt cannot tell a short diff
 * from a long one it was never shown, so it judges a partial view as if it were
 * the whole. Every cut that feeds a prompt goes through here.
 */

/** Text that fits is returned unchanged; otherwise the prefix plus one trailing line saying how much was left out. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… (${text.length - max} more characters truncated)`;
}
