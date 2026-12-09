/**
 * autorouter — the conversation slice handed to the effort classifier.
 *
 * The classifier is asked about the newest message, and a reply like "now add
 * the test" or "yes, go ahead" cannot be judged on its own. This module builds
 * the smallest history that makes such a reply legible, under a fixed budget.
 *
 * Two rules keep the budget honest:
 *
 *   - The FIRST user message is always kept: it is the task, and losing it to a
 *     window is the one omission that changes the answer.
 *   - The rest is the most recent tail. Messages are added newest-first and the
 *     oldest that would overflow is replaced by a marker saying how many were
 *     dropped, so a shortened history never looks like a short one.
 *
 * Pure, no pi imports: the caller passes plain text.
 */

/** Everything the classifier is ever shown, in characters. */
export const CONVERSATION_BUDGET = 4_000;

/** One message longer than this is cut in its middle, keeping head and tail. */
const MESSAGE_CAP = 700;

export interface Turn {
  role: "user" | "assistant" | string;
  text: string;
}

/** Keep both ends of a long message: the request at the start, the decision at the end. */
const clipMiddle = (text: string, cap: number): string => {
  if (text.length <= cap) return text;
  const head = Math.floor(cap * 0.6);
  const tail = cap - head;
  const omitted = text.length - cap;
  return `${text.slice(0, head)}\n… (${omitted} characters omitted) …\n${text.slice(text.length - tail)}`;
};

const render = (turn: Turn, text: string): string => `${turn.role === "user" ? "User" : "Assistant"}: ${text}`;

/**
 * Remove the turn that is being classified, when the host already recorded it.
 *
 * Whether the newest user message is on the branch before the classifier runs is
 * the host's business, not ours: this checks by CONTENT, so the history is right
 * either way. Dropping by position alone would silently lose a real turn in the
 * case where the message has not been recorded yet.
 */
export function dropCurrentPrompt(turns: readonly Turn[], prompt: string): Turn[] {
  const text = (prompt ?? "").trim();
  if (!text) return [...turns];
  const last = turns[turns.length - 1];
  if (last && last.role === "user" && last.text.trim() === text) return turns.slice(0, -1);
  return [...turns];
}

/**
 * The history block, or "" when there is nothing to add.
 *
 * `turns` is expected oldest-first, as a session branch is. Empty turns and
 * anything that is not user/assistant text are skipped.
 */
export function buildConversation(turns: readonly Turn[], budget = CONVERSATION_BUDGET): string {
  const usable = turns.filter(
    (turn) => (turn.role === "user" || turn.role === "assistant") && typeof turn.text === "string" && turn.text.trim(),
  );
  if (usable.length === 0) return "";

  const first = render(usable[0]!, clipMiddle(usable[0]!.text.trim(), MESSAGE_CAP));
  const tail = usable.slice(1);
  const chosen: string[] = [];
  let used = first.length;

  for (let i = tail.length - 1; i >= 0; i -= 1) {
    const line = render(tail[i]!, clipMiddle(tail[i]!.text.trim(), MESSAGE_CAP));
    // Room for the omission marker, so adding it never overflows the budget.
    if (used + line.length + 80 > budget) break;
    chosen.unshift(line);
    used += line.length;
  }

  const dropped = tail.length - chosen.length;
  const parts = [first];
  if (dropped > 0) parts.push(`… (${dropped} earlier message(s) omitted) …`);
  parts.push(...chosen);
  return parts.join("\n");
}
