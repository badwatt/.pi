/**
 * Unit tests for env-settings.
 *
 * Run with: node --test agent/extensions/env-settings/tests/env.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySettingsEnv, readSettingsEnv } from "../env.ts";

test("applySettingsEnv sets string values", () => {
  const target: NodeJS.ProcessEnv = {};
  applySettingsEnv({ PI_OLLAMA_WEB_TOOLS: "1", FOO: "" }, target);
  assert.deepEqual(target, { PI_OLLAMA_WEB_TOOLS: "1", FOO: "" });
});

test("applySettingsEnv overrides existing values", () => {
  const target: NodeJS.ProcessEnv = { FOO: "shell" };
  applySettingsEnv({ FOO: "settings" }, target);
  assert.equal(target.FOO, "settings");
});

test("applySettingsEnv ignores non-string values", () => {
  const target: NodeJS.ProcessEnv = { KEEP: "yes" };
  const origWarn = console.warn;
  const warnings: unknown[] = [];
  console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
  try {
    applySettingsEnv({ A: 1, B: true, C: null, D: ["x"] }, target);
  } finally {
    console.warn = origWarn;
  }
  assert.deepEqual(target, { KEEP: "yes" });
  assert.equal(warnings.length, 4);
});

test("readSettingsEnv parses env and ignores missing file", () => {
  const dir = mkdtempSync(join(tmpdir(), "env-settings-"));
  assert.equal(readSettingsEnv(join(dir, "missing.json")), undefined);
  const path = join(dir, "settings.json");
  writeFileSync(path, JSON.stringify({ env: { FOO: "1" } }));
  assert.deepEqual(readSettingsEnv(path), { FOO: "1" });
});

test("applySettingsEnv ignores missing or non-object env", () => {
  const target: NodeJS.ProcessEnv = {};
  applySettingsEnv(undefined, target);
  applySettingsEnv(null, target);
  applySettingsEnv("FOO=1", target);
  applySettingsEnv(["FOO=1"], target);
  assert.deepEqual(target, {});
});
