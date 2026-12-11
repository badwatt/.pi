export interface SessionCompactDependencies {
  enabled(ctx: any): boolean;
  currentModel(ctx: any): any;
  resolveWorker(ctx: any): CompactionModelRef | null;
  findModel(ctx: any, ref: CompactionModelRef): any;
  serialize(messages: any[]): string;
  supportedEffort(model: any): readonly string[];
  complete(
    ctx: any,
    model: any,
    prompt: string,
    options: { maxTokens?: number; reasoning?: string; signal?: AbortSignal },
  ): Promise<CompactionCompletion>;
}

/** The actual Pi hook, with host services injected so its flow is regression-testable. */
export function createSessionBeforeCompactHandler(deps: SessionCompactDependencies) {
  return async (event: any, ctx: any): Promise<any> => {
    if (!deps.enabled(ctx)) return;
    const current = deps.currentModel(ctx);
    const isAutorouterVirtual = current?.api === "pi-virtual" &&
      current.provider === "autorouter" && (current.id ?? current.modelId) === "auto";
    const worker = isAutorouterVirtual ? deps.resolveWorker(ctx) : null;
    const modelRef = compactionModelRef(current, "autorouter", "auto", worker);
    if (!modelRef) return;
    const model = deps.findModel(ctx, modelRef);
    if (!model) return;

    const preparation = event?.preparation;
    if (!preparation?.firstKeptEntryId || !Array.isArray(preparation.messagesToSummarize)) return;
    if (event.signal?.aborted) return { cancel: true };
    const { readFiles, modifiedFiles } = cumulativeCompactionFiles(preparation.fileOps, event.branchEntries ?? []);
    const levels = deps.supportedEffort(model);
    const reasoning = levels.includes("minimal") ? "minimal" : levels.includes("low") ? "low" : undefined;
    const retryReasoning = levels.includes("off") ? "off" : undefined;
    const result = await generateCompactionSummary({
      history: deps.serialize(preparation.messagesToSummarize),
      turnPrefix: deps.serialize(preparation.turnPrefixMessages ?? []),
      previousSummary: preparation.previousSummary,
      customInstructions: event.customInstructions,
      readFiles,
      modifiedFiles,
      maxTokens: typeof model.maxTokens === "number" ? model.maxTokens : undefined,
      reasoning,
      retryReasoning,
      signal: event.signal,
      complete: (prompt, options) => deps.complete(ctx, model, prompt, options),
    });
    if (!result) return event.signal?.aborted ? { cancel: true } : undefined;
    return {
      compaction: {
        summary: result.summary,
        firstKeptEntryId: preparation.firstKeptEntryId,
        tokensBefore: preparation.tokensBefore,
        usage: result.usage,
        details: { readFiles, modifiedFiles },
      },
    };
  };
}

export function cumulativeCompactionFiles(
  fileOps: { read?: Iterable<string>; edited?: Iterable<string>; written?: Iterable<string> } | null | undefined,
  branchEntries: Array<{ type?: string; details?: { readFiles?: unknown; modifiedFiles?: unknown } }> = [],
): { readFiles: string[]; modifiedFiles: string[] } {
  const modified = new Set([...(fileOps?.edited ?? []), ...(fileOps?.written ?? [])]);
  const read = new Set(fileOps?.read ?? []);
  for (const entry of branchEntries) {
    if (entry.type !== "compaction") continue;
    if (Array.isArray(entry.details?.readFiles)) {
      for (const path of entry.details.readFiles) if (typeof path === "string") read.add(path);
    }
    if (Array.isArray(entry.details?.modifiedFiles)) {
      for (const path of entry.details.modifiedFiles) if (typeof path === "string") modified.add(path);
    }
  }
  return {
    readFiles: [...read].filter((path) => !modified.has(path)).sort(),
    modifiedFiles: [...modified].sort(),
  };
}

export interface CompactionModelRef {
  provider: string;
  modelId: string;
}

/** Use the direct worker for a virtual router model, otherwise stay on Pi's current physical model. */
export function compactionModelRef(
  current: { provider?: unknown; id?: unknown; modelId?: unknown; api?: unknown } | null | undefined,
  virtualProvider: string,
  virtualId: string,
  worker: CompactionModelRef | null,
): CompactionModelRef | null {
  if (current?.api === "pi-virtual") {
    return current.provider === virtualProvider && (current.id ?? current.modelId) === virtualId ? worker : null;
  }
  const modelId = current?.id ?? current?.modelId;
  return typeof current?.provider === "string" && typeof modelId === "string"
    ? { provider: current.provider, modelId }
    : null;
}

export interface CompactionCompletion {
  stopReason: string;
  content: Array<{ type: string; text?: string }>;
  usage?: unknown;
}

export interface CompactionRetryOptions {
  history: string;
  turnPrefix: string;
  previousSummary?: string;
  customInstructions?: string;
  readFiles: string[];
  modifiedFiles: string[];
  maxTokens?: number;
  signal?: AbortSignal;
  complete: (prompt: string, options: { maxTokens?: number; reasoning?: string; signal?: AbortSignal }) => Promise<CompactionCompletion>;
  reasoning?: string;
  retryReasoning?: string;
}

const promptFor = (options: CompactionRetryOptions, retry: boolean): string => {
  const budget = retry
    ? "Be very brief: preserve only the active goal, constraints, decisions, progress, blockers, and next step. Target at most 500 words."
    : "Summarize the conversation for continuation. Preserve the active goal, constraints, decisions, progress, blockers, and next step. Be concise.";
  return [
    "Create a factual session summary. Do not answer the conversation or invent missing details. Use these headings: Goal, Constraints & Preferences, Progress (Done/In Progress/Blocked), Key Decisions, Next Steps, Critical Context.",
    budget,
    options.customInstructions ? `<custom-instructions>\n${options.customInstructions}\n</custom-instructions>` : "",
    options.previousSummary ? `<previous-summary>\n${options.previousSummary}\n</previous-summary>` : "",
    `<conversation-history>\n${options.history}\n</conversation-history>`,
    options.turnPrefix ? `<current-turn-prefix>\n${options.turnPrefix}\n</current-turn-prefix>` : "",
    options.readFiles.length ? `<read-files>\n${options.readFiles.join("\n")}\n</read-files>` : "",
    options.modifiedFiles.length ? `<modified-files>\n${options.modifiedFiles.join("\n")}\n</modified-files>` : "",
  ].filter(Boolean).join("\n\n");
};

const responseText = (response: CompactionCompletion): string =>
  response.content.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n").trim();

/** Generate a compaction summary, retrying one length-truncated result with a tighter budget. */
export async function generateCompactionSummary(options: CompactionRetryOptions): Promise<{ summary: string; usage?: unknown } | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (options.signal?.aborted) return undefined;
    try {
      const retry = attempt === 1;
      const reasoning = retry ? options.retryReasoning : options.reasoning;
      const response = await options.complete(promptFor(options, retry), {
        ...(typeof options.maxTokens === "number" ? { maxTokens: options.maxTokens } : {}),
        ...(reasoning && reasoning !== "off" ? { reasoning } : {}),
        signal: options.signal,
      });
      if (options.signal?.aborted) return undefined;
      if (response.stopReason === "length") continue;
      if (response.stopReason !== "stop") return undefined;
      const summary = responseText(response);
      if (!summary) return undefined;
      const fileLists = [
        options.readFiles.length ? `<read-files>\n${options.readFiles.join("\n")}\n</read-files>` : "",
        options.modifiedFiles.length ? `<modified-files>\n${options.modifiedFiles.join("\n")}\n</modified-files>` : "",
      ].filter(Boolean).join("\n\n");
      return { summary: fileLists ? `${summary}\n\n${fileLists}` : summary, usage: response.usage };
    } catch {
      return undefined;
    }
  }
  return undefined;
}
