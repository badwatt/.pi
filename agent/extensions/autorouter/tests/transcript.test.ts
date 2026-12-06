import assert from "node:assert/strict";
import { test } from "node:test";
import { lastAssistantAborted, lastAssistantError, lastAssistantText } from "../src/transcript.ts";

test("an empty or whitespace-only boss message yields no plan", () => {
  // This is the input to the handoff decision: "" must mean "nothing to hand
  // over", not "hand over an empty task".
  assert.equal(lastAssistantText([{ role: "assistant", content: "" }]), "");
  assert.equal(lastAssistantText([{ role: "assistant", content: "   \n\t " }]), "");
  assert.equal(lastAssistantText([{ role: "assistant", content: [] }]), "");
  assert.equal(lastAssistantText([{ role: "assistant", content: [{ type: "thinking", thinking: "hmm" }] }]), "");
  assert.equal(lastAssistantText([]), "");
  assert.equal(lastAssistantText([{ role: "user", content: "hi" }]), "");
});

test("a real plan comes back trimmed", () => {
  assert.equal(lastAssistantText([{ role: "assistant", content: "  Plan: do it  " }]), "Plan: do it");
  assert.equal(
    lastAssistantText([{ role: "assistant", content: [{ type: "text", text: "step 1" }, { type: "text", text: "step 2" }] }]),
    "step 1\nstep 2",
  );
});

test("the last assistant message wins", () => {
  const messages = [
    { role: "assistant", content: "first" },
    { role: "user", content: "go on" },
    { role: "assistant", content: "second" },
  ];
  assert.equal(lastAssistantText(messages), "second");
});

test("a provider error is read from the final assistant message only", () => {
  assert.deepEqual(
    lastAssistantError([{ role: "assistant", stopReason: "error", errorMessage: "insufficient balance" }]),
    { message: "insufficient balance" },
  );
  // An earlier success is not erased by a later failure elsewhere.
  assert.equal(
    lastAssistantError([
      { role: "assistant", stopReason: "error", errorMessage: "boom" },
      { role: "assistant", stopReason: "stop" },
    ]),
    null,
  );
  assert.equal(lastAssistantError([]), null);
});

test("an aborted run is recognised, so it is not treated as a finished one", () => {
  assert.equal(lastAssistantAborted([{ role: "assistant", stopReason: "aborted" }]), true);
  assert.equal(lastAssistantAborted([{ role: "assistant", stopReason: "stop" }]), false);
  assert.equal(lastAssistantAborted([{ role: "assistant", stopReason: "error", errorMessage: "x" }]), false);
  // Only the last assistant message decides, and a non-assistant tail is not it.
  assert.equal(
    lastAssistantAborted([
      { role: "assistant", stopReason: "aborted" },
      { role: "assistant", stopReason: "stop" },
    ]),
    false,
  );
  assert.equal(lastAssistantAborted([]), false);
  assert.equal(lastAssistantAborted([{ role: "user", content: "hi" }]), false);
});
