import assert from "node:assert/strict";
import { test } from "node:test";
import { compactionModelRef, cumulativeCompactionFiles, createSessionBeforeCompactHandler, generateCompactionSummary } from "../src/compaction.ts";

const response = (stopReason: string, text: string) => ({
  stopReason,
  content: [{ type: "text", text }],
});

test("a length-truncated summary is retried once with a shorter prompt and unchanged output cap", async () => {
  const attempts: Array<{ prompt: string; options: { maxTokens?: number; reasoning?: string } }> = [];
  const result = await generateCompactionSummary({
    history: "older turns",
    turnPrefix: "the start of the active turn",
    previousSummary: "earlier summary",
    customInstructions: "Keep the next deadline.",
    readFiles: ["src/read.ts"],
    modifiedFiles: ["src/edit.ts"],
    maxTokens: 8192,
    reasoning: "high",
    retryReasoning: "off",
    complete: async (prompt, options) => {
      attempts.push({ prompt, options });
      return attempts.length === 1 ? response("length", "partial; do not keep") : response("stop", "complete summary");
    },
  });

  assert.ok(result?.summary.startsWith("complete summary"));
  assert.equal(result?.usage, undefined);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0]?.options.maxTokens, 8192);
  assert.equal(attempts[0]?.options.reasoning, "high");
  assert.equal(attempts[1]?.options.maxTokens, 8192);
  assert.equal(attempts[1]?.options.reasoning, undefined);
  assert.match(attempts[1]?.prompt ?? "", /Target at most 500 words/);
  assert.match(attempts[1]?.prompt ?? "", /earlier summary/);
  assert.match(attempts[1]?.prompt ?? "", /active turn/);
  assert.match(attempts[1]?.prompt ?? "", /Keep the next deadline/);
  assert.ok(attempts[1]?.prompt.includes("src/read.ts"));
  assert.match(attempts[1]?.prompt ?? "", /<modified-files>/);
  assert.ok(result?.summary.includes("src/read.ts"));
  assert.ok(result?.summary.includes("src/edit.ts"));
  assert.doesNotMatch(result?.summary ?? "", /partial/);
});

test("two truncated summaries return no partial compaction", async () => {
  let attempts = 0;
  const result = await generateCompactionSummary({
    history: "history", turnPrefix: "", readFiles: [], modifiedFiles: [], maxTokens: 4096,
    complete: async () => { attempts++; return response("length", "partial"); },
  });
  assert.equal(attempts, 2);
  assert.equal(result, undefined);
});

test("an abort before or during a request never returns a summary", async () => {
  const before = new AbortController();


test("non-length errors fall back without an extra custom retry", async () => {
  let attempts = 0;
  const result = await generateCompactionSummary({
    history: "history", turnPrefix: "", readFiles: [], modifiedFiles: [], maxTokens: 4096,
    complete: async () => { attempts++; return response("error", "partial"); },
  });
  assert.equal(attempts, 1);
  assert.equal(result, undefined);
});
  before.abort();
  let attempts = 0;
  assert.equal(await generateCompactionSummary({
    history: "history", turnPrefix: "", readFiles: [], modifiedFiles: [], maxTokens: 4096, signal: before.signal,
    complete: async () => { attempts++; return response("stop", "summary"); },
  }), undefined);
  assert.equal(attempts, 0);

  const during = new AbortController();
  assert.equal(await generateCompactionSummary({
    history: "history", turnPrefix: "", readFiles: [], modifiedFiles: [], maxTokens: 4096, signal: during.signal,
    complete: async () => { during.abort(); return response("stop", "summary"); },
  }), undefined);
});


test("compaction stays on the current physical model or maps virtual autorouter to its worker", () => {
  const worker = { provider: "fake", modelId: "worker" };
  assert.deepEqual(compactionModelRef(
    { provider: "autorouter", id: "auto", api: "pi-virtual" }, "autorouter", "auto", worker,
  ), worker);
  assert.equal(compactionModelRef(
    { provider: "autorouter", id: "auto", api: "pi-virtual" }, "autorouter", "auto", null,
  ), null);
  assert.equal(compactionModelRef(
    { provider: "other-router", id: "auto", api: "pi-virtual" }, "autorouter", "auto", worker,
  ), null);
  assert.deepEqual(compactionModelRef(
    { provider: "openai-codex", id: "session-model" }, "autorouter", "auto", worker,
  ), { provider: "openai-codex", modelId: "session-model" });
});


test("file tracking carries prior compactions and excludes files later modified", () => {
  assert.deepEqual(cumulativeCompactionFiles(
    { read: new Set(["current-read", "later-modified"]), edited: new Set(["current-edit"]), written: new Set() },
    [
      { type: "compaction", details: { readFiles: ["prior-read", "later-modified"], modifiedFiles: ["prior-edit", "later-modified"] } },
      { type: "compaction", details: { readFiles: "malformed", modifiedFiles: [null, "prior-edit"] } },
    ],
  ), {
    readFiles: ["current-read", "prior-read"],
    modifiedFiles: ["current-edit", "later-modified", "prior-edit"],
  });
});


const compactEvent = (signal?: AbortSignal) => ({
  customInstructions: "Keep the deployment decision.",
  signal,
  branchEntries: [
    { type: "compaction", details: { readFiles: ["prior.ts"], modifiedFiles: ["changed.ts"] } },
  ],
  preparation: {
    messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "history" }] }],
    turnPrefixMessages: [{ role: "assistant", content: [{ type: "text", text: "turn prefix" }] }],
    previousSummary: "previous summary",
    firstKeptEntryId: "keep-id",
    tokensBefore: 90000,
    fileOps: { read: new Set(["current.ts"]), edited: new Set(), written: new Set() },
  },
});

const makeHook = (currentModel: any, answers: string[]) => {
  const selected: Array<{ provider: string; modelId: string }> = [];
  const calls: Array<{ model: any; prompt: string; options: any }> = [];
  let answer = 0;
  const hook = createSessionBeforeCompactHandler({
    enabled: () => true,
    currentModel: () => currentModel,
    resolveWorker: () => ({ provider: "fake", modelId: "worker" }),
    findModel: (_ctx, ref) => {
      selected.push(ref);
      return { ...ref, maxTokens: 8192 };
    },
    serialize: (messages) => JSON.stringify(messages),
    supportedEffort: () => ["off", "minimal", "low", "high"],
    complete: async (_ctx, model, prompt, options) => {
      calls.push({ model, prompt, options });
      const stopReason = answers[answer++] ?? "error";
      return response(stopReason, stopReason === "stop" ? "complete summary" : "partial");
    },
  });
  return { hook, selected, calls };
};

test("the registered compaction handler retries on the same worker and preserves Pi preparation", async () => {
  const { hook, selected, calls } = makeHook({ provider: "autorouter", id: "auto", api: "pi-virtual" }, ["length", "stop"]);
  const result = await hook(compactEvent(), {});
  assert.deepEqual(selected, [{ provider: "fake", modelId: "worker" }]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.model.provider, "fake");
  assert.deepEqual(calls[1]?.model, calls[0]?.model);
  assert.equal(calls[0]?.options.reasoning, "minimal");
  assert.equal(calls[0]?.options.maxTokens, 8192);
  assert.equal(calls[1]?.options.maxTokens, 8192);
  assert.equal(calls[1]?.options.reasoning, undefined);
  assert.match(calls[1]?.prompt ?? "", /Keep the deployment decision/);
  assert.match(calls[1]?.prompt ?? "", /turn prefix/);
  assert.match(calls[1]?.prompt ?? "", /previous summary/);
  assert.ok(result?.compaction.summary.startsWith("complete summary"));
  assert.ok(result?.compaction.summary.includes("<read-files>\ncurrent.ts\nprior.ts"));
  assert.ok(result?.compaction.summary.includes("<modified-files>\nchanged.ts"));
  assert.equal(result?.compaction.firstKeptEntryId, "keep-id");
  assert.equal(result?.compaction.tokensBefore, 90000);
  assert.deepEqual(result?.compaction.details, {
    readFiles: ["current.ts", "prior.ts"], modifiedFiles: ["changed.ts"],
  });
});

test("the registered hook keeps a physical model, declines other virtual models, and cancels", async () => {
  const physical = { provider: "openai-codex", id: "session-model", api: "openai-codex-responses" };
  const physicalHook = makeHook(physical, ["stop"]);
  const physicalResult = await physicalHook.hook(compactEvent(), {});
  assert.deepEqual(physicalHook.selected, [{ provider: "openai-codex", modelId: "session-model" }]);
  assert.ok(physicalResult?.compaction.summary.startsWith("complete summary"));

  const otherVirtual = makeHook({ provider: "other-router", id: "auto", api: "pi-virtual" }, ["stop"]);
  assert.equal(await otherVirtual.hook(compactEvent(), {}), undefined);
  assert.equal(otherVirtual.calls.length, 0);

  const controller = new AbortController();
  controller.abort();
  const cancelled = makeHook(physical, ["stop"]);
  assert.deepEqual(await cancelled.hook(compactEvent(controller.signal), {}), { cancel: true });
  assert.equal(cancelled.calls.length, 0);
});
