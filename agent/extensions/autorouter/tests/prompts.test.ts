import assert from "node:assert/strict";
import { test } from "node:test";
import { withSystemInstruction } from "../src/system-prompt.ts";

test("the request transcript carries the active role and delegated task", () => {
  const base = [{ role: "system", content: "base instructions", metadata: "preserved" }];
  const bossMessages = withSystemInstruction(base, "## Role: BOSS");
  assert.match(bossMessages?.[0]?.content ?? "", /base instructions/);
  assert.match(bossMessages?.[0]?.content ?? "", /Role: BOSS/);
  assert.equal(bossMessages?.[0]?.metadata, "preserved");

  const workerMessages = withSystemInstruction(base, "## Role: WORKER\nTask: fix the provider handoff");
  assert.match(workerMessages?.[0]?.content ?? "", /Role: WORKER/);
  assert.match(workerMessages?.[0]?.content ?? "", /fix the provider handoff/);
  assert.doesNotMatch(workerMessages?.[0]?.content ?? "", /Role: BOSS/);
  assert.equal(withSystemInstruction(base, undefined), undefined);
  assert.equal(withSystemInstruction([{ role: "user", content: "request" }], "instruction"), undefined);
});
