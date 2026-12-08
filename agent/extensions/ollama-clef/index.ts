import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const API = "ollama-system-one";
const PRICE = { input: 0.24, output: 0, cacheRead: 0.24, cacheWrite: 0 };

type Question = { type: "choice" | "score" | "bool"; [key: string]: unknown };
type Context = { state: unknown; questions: Record<string, Question>; images?: unknown[] };
type Options = { apiKey?: string; signal?: AbortSignal; headers?: Record<string, string> };
type Model = { api: string; provider: string; id: string; baseUrl: string };

const wireQuestions = (questions: Record<string, Question>): Record<string, Question> =>
  Object.fromEntries(
    Object.entries(questions).map(([id, q]) => [id, q.type === "bool" ? { ...q, type: "noul" as "bool" } : q]),
  );

const toAnswer = (q: Question, a: Record<string, unknown>): Record<string, unknown> => {
  if (q.type === "choice") return { type: "choice", choice: a.choice, probabilities: a.probabilities, confidence: a.confidence };
  if (q.type === "score") return { type: "score", score: a.score, confidence: a.confidence };
  return { type: "bool", probability: a.noul };
};

const toUsage = (raw: { input_tokens?: number; output_tokens?: number } | undefined): Record<string, unknown> | undefined => {
  if (!raw) return undefined;
  const input = raw.input_tokens ?? 0;
  const output = raw.output_tokens ?? 0;
  const cost = { input: (input * PRICE.input) / 1e6, output: 0, cacheRead: 0, cacheWrite: 0 };
  return { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { ...cost, total: cost.input } };
};

const classify = async (model: Model, context: Context, options?: Options): Promise<Record<string, unknown>> => {
  const base = { api: model.api, provider: model.provider, model: model.id, timestamp: Date.now() };
  try {
    if (context.images?.length) throw new Error(`${model.id} accepts text only`);
    if (!options?.apiKey) throw new Error("No OLLAMA_API_KEY");
    const res = await fetch(`${model.baseUrl.replace(/\/+$/u, "")}/systemone`, {
      method: "POST",
      headers: { ...options.headers, authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: model.id, state: context.state, questions: wireQuestions(context.questions) }),
      signal: options.signal,
    });
    const body = await res.json();
    if (!res.ok) throw new Error(`Ollama System One error (${res.status}): ${JSON.stringify(body)}`);
    const answers = Object.fromEntries(
      Object.entries(context.questions).map(([id, q]) => [id, toAnswer(q, body.answers?.[id] ?? {})]),
    );
    return { ...base, answers, usage: toUsage(body.usage), stopReason: "stop" };
  } catch (error) {
    const stopReason = options?.signal?.aborted ? "aborted" : "error";
    return { ...base, answers: {}, stopReason, errorMessage: error instanceof Error ? error.message : String(error) };
  }
};

export default (pi: ExtensionAPI): void => {
  pi.registerProvider("ollama-cloud-decisions", {
    name: "Ollama Cloud Decisions",
    baseUrl: "https://ollama.com/v1",
    apiKey: "$OLLAMA_API_KEY",
    models: [
      { type: "classifier", id: "clef:27b", name: "Clef 27B", api: API, input: ["text"], cost: PRICE, contextWindow: 65536 },
    ],
    classifiers: { [API]: { classify } },
  } as never);
};
