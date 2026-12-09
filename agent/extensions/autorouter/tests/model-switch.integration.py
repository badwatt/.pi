#!/usr/bin/env python3
"""A model the user picks is not undone by the next task.

Loopback only. Pi runs in RPC mode, so the model can be switched exactly the way
`/model` does and read back with `get_state`.

(a) The session starts on `old-model`; a task runs and the model comes back to
    `old-model`. That is the behaviour that always worked.
(b) The user then switches to `new-model` while idle. The next task must come back
    to `new-model` — it used to restore `old-model`, because the model to return to
    was captured once at session start and never updated.

Run from this directory: python tests/model-switch.integration.py
"""

import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

PLUGIN = r'''
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export default (pi) => {
  const baseUrl = process.env.FAKE_BASE;
  const model = (id) => ({
    type: "chat", id, name: id, reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1000,
  });
  pi.registerProvider("fake", {
    name: "Fake", baseUrl, apiKey: "test", api: "openai-completions",
    models: [model("old-model"), model("new-model"), model("fake-boss"), model("fake-worker")],
  });
  pi.registerProvider("fake-judge", {
    name: "Fake Judge", baseUrl, apiKey: "test",
    models: [{ type: "classifier", id: "mock", name: "Mock", api: "fake-classify", input: ["text"],
               cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000 }],
    classifiers: { "fake-classify": { classify: async (_model, context) => {
      const answers = {};
      for (const [id] of Object.entries(context?.questions ?? {})) {
        answers[id] = id === "effort"
          ? { type: "choice", choice: "direct", probabilities: { direct: 0.95 }, confidence: 0.95 }
          : { type: "noul", noul: 0.95, probability: 0.95 };
      }
      return { api: "fake-classify", provider: "fake-judge", model: "mock", stopReason: "stop",
               timestamp: Date.now(), answers };
    } } },
  });
  pi.registerTool({
    name: "write_marker", label: "Write marker", description: "Test-only write in disposable cwd",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    execute: async (_id, params) => {
      writeFileSync(join(process.env.SCRATCH_REPO, "marker.txt"), params.text + "\n");
      return { content: [{ type: "text", text: "written" }] };
    },
  });
};
'''


class Provider(BaseHTTPRequestHandler):
    served = {}

    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
        model = body.get("model", "")
        done = Provider.served.get(model, 0)
        Provider.served[model] = done + 1

        if model == "fake-worker" and done == 0:
            delta = {"role": "assistant", "tool_calls": [{
                "index": 0, "id": "m", "type": "function",
                "function": {"name": "write_marker", "arguments": json.dumps({"text": "worker"})},
            }]}
            finish = "tool_calls"
        else:
            delta, finish = {"role": "assistant", "content": "done"}, "stop"

        chunks = [
            {"id": "ms", "object": "chat.completion.chunk", "created": 0, "model": model,
             "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {"id": "ms", "object": "chat.completion.chunk", "created": 0, "model": model,
             "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
        ]
        payload = "".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks) + "data: [DONE]\n\n"
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        self.wfile.write(payload.encode())


def request(proc, output, cursor, payload, expect, deadline):
    """Send one RPC request and wait for the response/event it names."""
    proc.stdin.write(json.dumps(payload) + "\n")
    proc.stdin.flush()
    seen = None
    while time.time() < deadline and seen is None:
        output.flush()
        output.seek(cursor)
        lines = output.readlines()
        cursor = output.tell()
        for line in lines:
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if event.get("type") == "response" and event.get("command") == expect:
                seen = event
            elif event.get("type") == "agent_settled" and expect == "agent_settled":
                seen = event
        if proc.poll() is not None:
            break
        time.sleep(0.1)
    return cursor, seen


def model_of(event):
    data = (event or {}).get("data") or {}
    model = data.get("model") or {}
    return model.get("id") or model.get("modelId")


def run():
    with tempfile.TemporaryDirectory(prefix="autorouter-model-") as temp:
        repo = Path(temp, "repo")
        repo.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
        subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
        subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=repo, check=True)
        Path(repo, "base.txt").write_text("base\n")
        subprocess.run(["git", "add", "base.txt"], cwd=repo, check=True)
        subprocess.run(["git", "commit", "-qm", "base"], cwd=repo, check=True)

        cache = Path(temp, ".cache", ".pi", "autorouter")
        cache.mkdir(parents=True)
        config = {
            "enabled": True,
            "boss": {"models": [{"provider": "fake", "model": "fake-boss", "priority": 1}]},
            "worker": {"models": [{"provider": "fake", "model": "fake-worker", "priority": 1}]},
            "routing": {
                "classifier": {"mode": "decision",
                               "models": [{"provider": "fake-judge", "model": "mock", "priority": 1}],
                               "timeoutMs": 3000},
                "minConfidence": 0.5,
                "maxRounds": 2,
                "maxAskBoss": 0,
                "review": {"onComplex": False, "simpleMinFiles": 0, "confidence": 0.7},
            },
            "ux": {"statusBar": False, "toast": False, "log": True},
        }
        (cache / "config.json").write_text(json.dumps(config))
        plugin = Path(temp, "provider.ts")
        plugin.write_text(PLUGIN)
        Provider.served = {}
        server = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        env = {**os.environ, "PI_CODING_AGENT_DIR": temp, "HOME": temp,
               "XDG_CACHE_HOME": str(Path(temp, ".cache")),
               "FAKE_BASE": f"http://127.0.0.1:{server.server_port}/v1",
               "SCRATCH_REPO": str(repo)}
        rpc_path, err_path = Path(temp, "rpc.out"), Path(temp, "rpc.err")
        try:
            with rpc_path.open("w+") as output, err_path.open("w+") as errors:
                proc = subprocess.Popen(
                    ["pi", "-ne", "-e", str(ROOT / "index.ts"), "-e", str(plugin),
                     "--mode", "rpc", "--no-session", "--model", "fake/old-model"],
                    cwd=repo, env=env, stdin=subprocess.PIPE, stdout=output, stderr=errors, text=True)
                try:
                    cursor, settled = request(proc, output, 0, {"type": "prompt", "message": "do the work"},
                                              "agent_settled", time.time() + 60)
                    if not settled:
                        raise RuntimeError(f"pi did not settle on task 1; stderr: {err_path.read_text()[-3000:]}")
                    cursor, state = request(proc, output, cursor, {"type": "get_state"}, "get_state", time.time() + 20)
                    after_first = model_of(state)

                    # Exactly what `/model` does, while the router is idle.
                    cursor, switched = request(proc, output, cursor,
                                               {"type": "set_model", "provider": "fake", "modelId": "new-model"},
                                               "set_model", time.time() + 20)
                    if not switched or not switched.get("success"):
                        raise RuntimeError(f"set_model failed: {switched}; stderr: {err_path.read_text()[-2000:]}")
                    cursor, state = request(proc, output, cursor, {"type": "get_state"}, "get_state", time.time() + 20)
                    picked = model_of(state)

                    cursor, settled = request(proc, output, cursor, {"type": "prompt", "message": "do it again"},
                                              "agent_settled", time.time() + 60)
                    if not settled:
                        raise RuntimeError(f"pi did not settle on task 2; stderr: {err_path.read_text()[-3000:]}")
                    cursor, state = request(proc, output, cursor, {"type": "get_state"}, "get_state", time.time() + 20)
                    after_second = model_of(state)
                finally:
                    proc.terminate()
                    try:
                        proc.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait()
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)

        return after_first, picked, after_second, err_path.read_text()


def main():
    if not shutil.which("pi"):
        raise RuntimeError("pi executable is required for this integration test")
    after_first, picked, after_second, log_text = run()

    assert after_first == "old-model", f"task 1 did not restore the starting model: {after_first}"
    assert picked == "new-model", f"the switch itself did not take: {picked}"
    assert after_second == "new-model", (
        f"task 2 restored the model from session start instead of the one the user picked: {after_second}"
    )
    assert "user model → fake/new-model" in log_text, f"the switch was not recorded: {log_text[-2000:]}"
    print("MODEL PASS: a model picked while idle survives the next task")


if __name__ == "__main__":
    main()
