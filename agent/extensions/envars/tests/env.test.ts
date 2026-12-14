/**
 * Unit tests for envars.
 *
 * Run with: node --test agent/extensions/envars/tests/env.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applySettingsEnv, expandHome, readSettingsEnv } from "../env.ts";

test("applySettingsEnv sets string values", () => {
  const target: NodeJS.ProcessEnv = {};
  applySettingsEnv({ PI_OLLAMA_WEB_TOOLS: "1", FOO: "" }, target);
  assert.deepEqual(target, { PI_OLLAMA_WEB_TOOLS: "1", FOO: "" });
});

test("applySettingsEnv stringifies number and boolean values", () => {
  const target: NodeJS.ProcessEnv = {};
  applySettingsEnv({ N: 42, F: false, T: true }, target);
  assert.deepEqual(target, { N: "42", F: "false", T: "true" });
});

test("applySettingsEnv overrides existing values", () => {
  const target: NodeJS.ProcessEnv = { FOO: "shell" };
  applySettingsEnv({ FOO: "settings" }, target);
  assert.equal(target.FOO, "settings");
});

test("applySettingsEnv ignores null, arrays, and objects", () => {
  const target: NodeJS.ProcessEnv = { KEEP: "yes" };
  const origWarn = console.warn;
  const warnings: unknown[] = [];
  console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
  try {
    applySettingsEnv({ A: null, B: ["x"], C: { d: 1 } }, target);
  } finally {
    console.warn = origWarn;
  }
  assert.deepEqual(target, { KEEP: "yes" });
  assert.equal(warnings.length, 3);
});

test("readSettingsEnv parses env and ignores missing file", () => {
  const dir = mkdtempSync(join(tmpdir(), "envars-"));
  assert.equal(readSettingsEnv(join(dir, "missing.json")), undefined);
  const path = join(dir, "settings.json");
  writeFileSync(path, JSON.stringify({ env: { FOO: "1" } }));
  assert.deepEqual(readSettingsEnv(path), { FOO: "1" });
});

test("expandHome expands a leading tilde only", () => {
  const home = homedir();
  assert.equal(expandHome("~"), home);
  assert.equal(expandHome("~/a/b"), join(home, "a", "b"));
  assert.equal(expandHome("/abs/~x"), "/abs/~x");
  assert.equal(expandHome("plain"), "plain");
});

test("applySettingsEnv expands tilde in values", () => {
  const target: NodeJS.ProcessEnv = {};
  applySettingsEnv({ P: "~/data" }, target);
  assert.equal(target.P, join(homedir(), "data"));
});

test("applySettingsEnv ignores missing or non-object env", () => {
  const target: NodeJS.ProcessEnv = {};
  applySettingsEnv(undefined, target);
  applySettingsEnv(null, target);
  applySettingsEnv("FOO=1", target);
  applySettingsEnv(["FOO=1"], target);
  assert.deepEqual(target, {});
});
