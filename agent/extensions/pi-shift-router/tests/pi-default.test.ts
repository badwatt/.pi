import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveDefaults } from "../src/pi-default.ts";

test("follow the configured default without replacing the saved reference or fallback", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "shift-default-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settings.json");
  const alias = { provider: "pi", model: "defaultModel", priority: 1 };
  const fallback = { provider: "other", model: "chat", priority: 2 };
  const chain = [alias, fallback];
  assert.deepEqual(resolveDefaults(chain, path), [fallback]);
  for (const [defaultProvider, defaultModel] of [["one", "a"], ["two", "nested/b"]]) {
    writeFileSync(path, JSON.stringify({ defaultProvider, defaultModel }));
    assert.deepEqual(resolveDefaults(chain, path), [{ provider: defaultProvider, model: defaultModel, priority: 1 }, fallback]);
    assert.equal(chain[0].model, "defaultModel");
  }
});
