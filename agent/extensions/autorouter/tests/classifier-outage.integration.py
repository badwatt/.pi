#!/usr/bin/env python3
"""A configured classifier that never answers must not escalate every task.

Loopback only: a fake provider serves both chat models and a classifier that
always fails, so the two ways of "nobody answered the effort question" can be
told apart by watching which model actually receives the turn.

  - classifier configured but dead  -> the worker starts (no boss turn spent)
  - classifier off (or unconfigured) -> the boss plans, as documented

Run from this directory: python tests/classifier-outage.integration.py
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

ROOT = Path(__file__).resolve().parent.parent

PLUGIN = '''
import { writeFileSync } from "node:fs";

export default function (pi) {
  const baseUrl = process.env.FAKE_BASE;
  const model = (id) => ({
    type: "chat", id, name: id,
    input: ["text"], cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
    contextWindow: 8000, maxTokens: 1000,
  });
  pi.registerProvider("fake", {
    name: "Fake", baseUrl, apiKey: "test", api: "openai-completions",
    models: [model("fake-worker"), model("fake-boss")],
  });
  pi.registerProvider("fake-judge", {
    name: "Fake Judge", baseUrl, apiKey: "test",
    models: [{ type: "classifier", id: "mock", name: "Mock", api: "fake-classify", input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000 }],
    classifiers: { "fake-classify": { classify: async () => { throw new Error("classifier is down"); } } },
  });
  pi.registerTool({
    name: "write_marker", label: "Write marker", description: "Test-only write in disposable cwd",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    execute: async (_id, params) => {
      writeFileSync("marker.txt", params.text + "\\n");
      return { content: [{ type: "text", text: "written" }] };
    },
  });
};
'''


class Provider(BaseHTTPRequestHandler):
    requests = []

    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
        self.requests.append(body)
        model = body.get("model", "")
        if model == "fake-boss":
            # The boss delegates, so a planning turn is never mistaken for a
            # missing one: it leaves a trace in the fake provider's log.
            delta = {"role": "assistant", "tool_calls": [{
                "id": "c1", "type": "function",
                "function": {"name": "delegate_to_worker", "arguments": json.dumps({"task": "Use write_marker to create marker.txt."})},
            }]}
        else:
            done = any(r.get("model") == "fake-worker" for r in Provider.requests[:-1])
            if done:
                delta = {"role": "assistant", "content": "done"}
            else:
                delta = {"role": "assistant", "tool_calls": [{
                    "id": "c2", "type": "function",
                    "function": {"name": "write_marker", "arguments": json.dumps({"text": "worker ran"})},
                }]}
        chunk = {"id": "x", "object": "chat.completion.chunk", "created": 1, "model": model,
                 "choices": [{"index": 0, "delta": delta,
                               "finish_reason": "tool_calls" if delta.get("tool_calls") else "stop"}]}
        payload = f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n".encode()
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


def run_scenario(mode, expect_boss):
    with tempfile.TemporaryDirectory(prefix="autorouter-classifier-outage-") as temp:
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
                "classifier": {
                    "mode": mode,
                    "models": [{"provider": "fake-judge", "model": "mock", "priority": 1}],
                    "timeoutMs": 3000,
                },
                "minConfidence": 0.5,
                "maxRounds": 1,
                "maxAskBoss": 0,
                "review": {"onComplex": False, "simpleMinFiles": 0, "confidence": 0.7},
            },
            "ux": {"statusBar": False, "toast": False, "log": True},
        }
        Path(cache, "config.json").write_text(json.dumps(config))
        plugin = Path(temp, "provider.ts")
        plugin.write_text(PLUGIN)
        Provider.requests = []
        server = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        env = {
            **os.environ,
            "PI_CODING_AGENT_DIR": temp,
            "HOME": temp,
            "XDG_CACHE_HOME": str(Path(temp, ".cache")),
            "FAKE_BASE": f"http://127.0.0.1:{server.server_port}/v1",
        }
        rpc_path, err_path = Path(temp, "rpc.out"), Path(temp, "rpc.err")
        try:
            with rpc_path.open("w+") as output, err_path.open("w+") as errors:
                proc = subprocess.Popen(
                    ["pi", "-ne", "-e", str(ROOT / "index.ts"), "-e", str(plugin),
                     "--mode", "rpc", "--no-session", "--model", "fake/fake-worker"],
                    cwd=repo, env=env, stdin=subprocess.PIPE, stdout=output, stderr=errors, text=True,
                )
                cursor, settled = 0, False
                deadline = time.time() + 40
                try:
                    proc.stdin.write(json.dumps({"type": "prompt", "message": "Use write_marker to create marker.txt."}) + "\n")
                    proc.stdin.flush()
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
                    if not settled:
                        raise RuntimeError(f"Pi did not settle; stderr: {err_path.read_text()[-3000:]}")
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

        models = [request.get("model") for request in Provider.requests]
        worker_calls = [m for m in models if m == "fake-worker"]
        assert worker_calls, f"the worker never ran; requests={models}; stderr: {err_path.read_text()[-2000:]}"
        if expect_boss:
            # No classifier configured: planning every turn is the documented
            # behaviour, so the boss is the first model asked.
            assert models[0] == "fake-boss", f"an off classifier must still plan first; requests={models}"
            assert "effort=plan via=fallback" in err_path.read_text(), "mode=off should have planned"
        else:
            # Configured but dead: the turn starts on the worker, and the boss is
            # never the model that opens the task.
            assert models[0] == "fake-worker", f"a dead classifier must not plan first; requests={models}"
            log_text = err_path.read_text()
            assert "classifier unavailable" in log_text, "the outage was not reported"
            assert "effort=direct via=fallback" in log_text, "a dead classifier should not escalate"
        assert Path(repo, "marker.txt").read_text().strip() == "worker ran", (
            "the task did not complete; "
            f"requests={models}; stderr: {err_path.read_text()[-2000:]}"
        )
        label = "mode=decision, classifier dead" if not expect_boss else "mode=off"
        print(f"OUTAGE PASS: {label} → {'boss planned' if expect_boss else 'worker started'}")


def main():
    if not shutil.which("pi"):
        raise RuntimeError("pi executable is required for this integration test")
    run_scenario("decision", expect_boss=False)
    run_scenario("off", expect_boss=True)


if __name__ == "__main__":
    main()
