/** Append a request-scoped role instruction to Pi's provider-neutral transcript. */
interface TranscriptMessage {
  role?: string;
  content?: unknown;
  [key: string]: unknown;
}

export function withSystemInstruction(
  messages: readonly TranscriptMessage[],
  instruction: string | undefined,
): TranscriptMessage[] | undefined {
  if (!instruction) return undefined;
  const index = messages.findIndex((message) => message?.role === "system");
  if (index < 0 || typeof messages[index]?.content !== "string") return undefined;
  const rewritten = [...messages];
  rewritten[index] = {
    ...messages[index],
    content: `${messages[index].content}\n\n${instruction}`,
  };
  return rewritten;
}
