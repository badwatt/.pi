#!/usr/bin/env python3
"""Probe: when a model answers 429, who retries — Pi or the router?

Worker chain has two models. `flaky` answers 429 every time and `good` answers
normally, so the only question is how many times `flaky` is asked before the
router moves on.

Prints the request sequence and the router's own log lines, then asserts the
behaviour we want: one 429 is enough to move to the next model.

Run from this directory: python tests/retry-takeover.integration.py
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
    models: [model("flaky"), model("good"), model("fake-boss")],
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
    name: "write_marker", label: "Write marker", description: "Test-only write",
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
    order = []

    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
        model = body.get("model", "")
        Provider.order.append(model)
        done = Provider.served.get(model, 0)
        Provider.served[model] = done + 1

        if model == "flaky":
            # A 429 with an EMPTY body, which is what many providers return: pi
            # reports it as "429 status code (no body)". This is the case that was
            # not recognised, so pi spent its own retries on the dead model.
            self.send_response(429)
            self.send_header("content-length", "0")
            self.end_headers()
            return

        if model == "good" and done == 0:
            delta = {"role": "assistant", "tool_calls": [{
                "index": 0, "id": "m", "type": "function",
                "function": {"name": "write_marker", "arguments": json.dumps({"text": "good"})},
            }]}
            finish = "tool_calls"
        else:
            delta, finish = {"role": "assistant", "content": "done"}, "stop"

        chunks = [
            {"id": "rt", "object": "chat.completion.chunk", "created": 0, "model": model,
             "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {"id": "rt", "object": "chat.completion.chunk", "created": 0, "model": model,
             "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
        ]
        payload = "".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks) + "data: [DONE]\n\n"
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        self.wfile.write(payload.encode())


def send_prompt(proc, output, cursor, message, deadline):
    proc.stdin.write(json.dumps({"type": "prompt", "message": message}) + "\n")
    proc.stdin.flush()
    settled = False
    while time.time() < deadline and not settled:
        output.flush()
        output.seek(cursor)
        lines = output.readlines()
        cursor = output.tell()
        for line in lines:
            try:
                settled |= json.loads(line).get("type") == "agent_settled"
            except json.JSONDecodeError:
                pass
        if proc.poll() is not None:
            break
        time.sleep(0.1)
    return cursor, settled


def run(worker_models, tag):
    with tempfile.TemporaryDirectory(prefix=f"autorouter-429-{tag}-") as temp:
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
            "worker": {"models": worker_models},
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
        Provider.order = []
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
                     "--mode", "rpc", "--no-session", "--model", "fake/flaky"],
                    cwd=repo, env=env, stdin=subprocess.PIPE, stdout=output, stderr=errors, text=True)
                try:
                    cursor, settled = send_prompt(proc, output, 0, "do the work", time.time() + 90)
                    if not settled:
                        raise RuntimeError(f"pi did not settle; stderr: {err_path.read_text()[-3000:]}")
                    marker = Path(repo, "marker.txt").exists()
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

        return list(Provider.order), marker, err_path.read_text()


def main():
    if not shutil.which("pi"):
        raise RuntimeError("pi executable is required for this integration test")
    two = [
        {"provider": "fake", "model": "flaky", "priority": 1},
        {"provider": "fake", "model": "good", "priority": 2},
    ]
    one = [{"provider": "fake", "model": "flaky", "priority": 1}]

    order, marker, log_text = run(two, "two")
    flaky_calls = order.count("flaky")
    print(f"[two models] requests: {order}")
    for line in log_text.splitlines():
        if "route" in line or "429" in line or "failed" in line:
            print("  " + line.strip()[:160])

    assert "good" in order, f"the router never reached the second model: {order}"
    assert marker, "the failover model never ran the tool"
    assert flaky_calls == 1, (
        f"a 429 should move to the next model at once, but flaky was asked {flaky_calls} times"
    )
    print("RETRY PASS: one 429 is enough to move to the next model")

    # A chain with a single entry is the common case, and it is the one where
    # failover has nowhere to go. Nothing replaces the dead model, so the only
    # thing that can be right here is saying WHY — once, not once per attempt.
    order, _marker, log_text = run(one, "one")
    notice = "no other model is in the worker chain"
    seen = log_text.count(notice)
    print(f"[single model] requests: {order}")
    print(f"[single model] notice lines: {seen}")
    for line in log_text.splitlines():
        if "dead end" in line or "chat" in line or "429" in line or "failed" in line:
            print("  " + line.strip()[:160])

    assert "good" not in order, f"a single-entry chain cannot reach another model: {order}"
    assert log_text.count("failed (429)") >= 1, "the 429 never reached the failover path"
    assert seen == 1, (
        f"the user should be told once why there is no failover, saw {seen} notices"
    )
    print("DEAD END PASS: a chain with nowhere to go says why, exactly once")


if __name__ == "__main__":
    main()
