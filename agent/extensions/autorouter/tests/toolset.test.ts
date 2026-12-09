import assert from "node:assert/strict";
import { test } from "node:test";
import { baselineToolSet, ROUTER_ONLY_TOOLS, WRITE_TOOLS } from "../src/toolset.ts";

test("a narrowed active set is not the session's tool set", () => {
  // The boss phase is running: pi reports the read-only set as active, while the
  // catalog still knows the session can write.
  const previous = ["read", "edit", "write", "bash"];
  assert.deepEqual(
    baselineToolSet({ active: ["read"], known: ["read", "edit", "write", "bash"], previous }),
    previous,
    "learning from a boss phase would strip the write tools for good",
  );
});

test("an unnarrowed set is the baseline, minus the router's own tools", () => {
  const active = ["read", "edit", "write", "bash", "delegate_to_worker", "report_partial"];
  const known = ["read", "edit", "write", "bash"];
  const out = baselineToolSet({ active, known, previous: [] });
  assert.deepEqual(out, ["read", "edit", "write", "bash"]);
  for (const name of ROUTER_ONLY_TOOLS) assert.ok(!out.includes(name), name);
});

test("a session with no write tools of its own is not 'narrowed'", () => {
  // A read-only setup must keep being learnable: nothing in the catalog can write,
  // so the active set is the truth and the baseline may be empty.
  const out = baselineToolSet({ active: ["read", "grep"], known: ["read", "grep"], previous: ["stale"] });
  assert.deepEqual(out, ["read", "grep"]);
});

test("the write-tool list is the one the boss blocks", () => {
  // Kept here as data so the two cannot drift apart silently.
  assert.deepEqual([...WRITE_TOOLS].sort(), ["bash", "edit", "write"]);
});
