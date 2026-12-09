import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";

test("configured efforts are retained independently for boss and worker entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "autorouter-config-"));
  try {
    await mkdir(join(root, ".pi"), { recursive: true });
    await writeFile(join(root, ".pi", "autorouter.json"), JSON.stringify({
      boss: { models: [{ provider: "fake", model: "same", priority: 1, thinkingLevel: "high" }] },
      worker: { models: [{ provider: "fake", model: "same", priority: 1, thinkingLevel: "low" }] },
    }));
    const { config } = await loadConfig(root);
    assert.equal(config.boss.models[0]?.thinkingLevel, "high");
    assert.equal(config.worker.models[0]?.thinkingLevel, "low");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy chain entries without thinkingLevel remain valid and inherit", async () => {
  const root = await mkdtemp(join(tmpdir(), "autorouter-config-"));
  try {
    await mkdir(join(root, ".pi"), { recursive: true });
    await writeFile(join(root, ".pi", "autorouter.json"), JSON.stringify({
      boss: { models: [{ provider: "fake", model: "same", priority: 1 }] },
      worker: { models: [{ provider: "fake", model: "same", priority: 1 }] },
    }));
    const { config } = await loadConfig(root);
    assert.deepEqual(config.boss.models, [{ provider: "fake", model: "same", priority: 1 }]);
    assert.deepEqual(config.worker.models, [{ provider: "fake", model: "same", priority: 1 }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a config without a reviewer keeps no reviewer key", async () => {
  const root = await mkdtemp(join(tmpdir(), "autorouter-config-"));
  try {
    await mkdir(join(root, ".pi"), { recursive: true });
    await writeFile(join(root, ".pi", "autorouter.json"), JSON.stringify({
      boss: { models: [{ provider: "fake", model: "b", priority: 1 }] },
      worker: { models: [{ provider: "fake", model: "w", priority: 1 }] },
    }));
    const { config } = await loadConfig(root);
    // Absent, not defaulted: pickReviewer reads presence to decide whether the
    // user asked for a separate reviewer at all.
    assert.equal("reviewer" in config, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a configured reviewer chain is read as written", async () => {
  const root = await mkdtemp(join(tmpdir(), "autorouter-config-"));
  try {
    await mkdir(join(root, ".pi"), { recursive: true });
    await writeFile(join(root, ".pi", "autorouter.json"), JSON.stringify({
      reviewer: { models: [{ provider: "fake", model: "cheap", priority: 1 }] },
    }));
    const { config } = await loadConfig(root);
    assert.deepEqual(config.reviewer?.models.map((m) => m.model), ["cheap"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
