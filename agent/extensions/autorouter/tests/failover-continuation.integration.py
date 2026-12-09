#!/usr/bin/env python3
"""A failover continues the task, and does it without paying a second turn.

Two runs, same prompt, same fake provider:

  A. the model answers 429 -> pi retries by itself, so the router must NOT ask for
     a continuation (asking would deliver a second copy of the turn into pi's own
     retry, which the new model then answers twice).
  B. the model answers 402 -> pi does not retry, so the router MUST ask for one
     continuation at `agent_before_settle`, or the task dies on a dead model.

Neither case looks at the error code: the only thing that decides is whether a run
started by itself, which is why both are asserted together.

Run from this directory: python tests/failover-continuation.integration.py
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
export default (pi) => {
  const baseUrl = process.env.FAKE_BASE;
  const model = (id) => ({
    type: "chat", id, name: id, reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1000,
  });
  pi.registerProvider("fake", {
    name: "Fake", baseUrl, apiKey: "test", api: "openai-completions",
    models: [model("dead"), model("good"), model("fake-boss")],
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
};
'''


class Provider(BaseHTTPRequestHandler):
    served = {}
    order = []
    # 429 makes pi retry the request; 402 does not. Both are failover-worthy.
    status = 429

    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
        model = body.get("model", "")
        Provider.served[model] = Provider.served.get(model, 0) + 1
        Provider.order.append(model)

        if model == "dead":
            if Provider.status == 429:
                # The empty-body shape pi reports as "429 status code (no body)".
                self.send_response(429)
                self.send_header("content-length", "0")
                self.end_headers()
            else:
                payload = json.dumps(
                    {"error": {"message": "insufficient_balance", "type": "invalid_request_error"}}
                ).encode()
                self.send_response(402)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(payload)))
                self.end_headers()
                # Headers first: writing the body before them sends a malformed
                # response, and pi retries that instead of failing over.
                self.wfile.write(payload)
            return

        chunks = [
            {"id": "x", "object": "chat.completion.chunk", "created": 0, "model": model,
             "choices": [{"index": 0, "delta": {"role": "assistant", "content": "done"}, "finish_reason": None}]},
            {"id": "x", "object": "chat.completion.chunk", "created": 0, "model": model,
             "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
        ]
        payload = "".join("data: " + json.dumps(c) + "\n\n" for c in chunks) + "data: [DONE]\n\n"
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        self.wfile.write(payload.encode())


def run(status, tag):
    with tempfile.TemporaryDirectory(prefix=f"failover-{tag}-") as temp:
        repo = Path(temp, "repo")
        repo.mkdir()
        for cmd in (["git", "init", "-q"], ["git", "config", "user.name", "T"],
                    ["git", "config", "user.email", "t@example.invalid"]):
            subprocess.run(cmd, cwd=repo, check=True)
        Path(repo, "base.txt").write_text("base\n")
        subprocess.run(["git", "add", "base.txt"], cwd=repo, check=True)
        subprocess.run(["git", "commit", "-qm", "base"], cwd=repo, check=True)

        cache = Path(temp, ".cache", ".pi", "autorouter")
        cache.mkdir(parents=True)
        (cache / "config.json").write_text(json.dumps({
            "enabled": True,
            "boss": {"models": [{"provider": "fake", "model": "fake-boss", "priority": 1}]},
            "worker": {"models": [
                {"provider": "fake", "model": "dead", "priority": 1},
                {"provider": "fake", "model": "good", "priority": 2},
            ]},
            "routing": {
                "classifier": {"mode": "decision",
                               "models": [{"provider": "fake-judge", "model": "mock", "priority": 1}],
                               "timeoutMs": 3000},
                "minConfidence": 0.5, "maxRounds": 2, "maxAskBoss": 0,
                "review": {"onComplex": False, "simpleMinFiles": 0, "confidence": 0.7},
            },
            "ux": {"statusBar": False, "toast": False, "log": True},
        }))
        plugin = Path(temp, "provider.ts")
        plugin.write_text(PLUGIN)
        Provider.served, Provider.order, Provider.status = {}, [], status
        server = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        env = {**os.environ, "PI_CODING_AGENT_DIR": temp, "HOME": temp,
               "XDG_CACHE_HOME": str(Path(temp, ".cache")),
               "FAKE_BASE": f"http://127.0.0.1:{server.server_port}/v1"}
        out, err = Path(temp, "out"), Path(temp, "err")
        settled = False
        with out.open("w+") as o, err.open("w+") as e:
            proc = subprocess.Popen(
                ["pi", "-ne", "-e", str(ROOT / "index.ts"), "-e", str(plugin),
                 "--mode", "rpc", "--no-session", "--model", "fake/dead"],
                cwd=repo, env=env, stdin=subprocess.PIPE, stdout=o, stderr=e, text=True)
            try:
                proc.stdin.write(json.dumps({"type": "prompt", "message": "do the work"}) + "\n")
                proc.stdin.flush()
                deadline = time.time() + 90
                while time.time() < deadline and not settled:
                    o.flush()
                    o.seek(0)
                    for line in o.readlines():
                        try:
                            settled |= json.loads(line).get("type") == "agent_settled"
                        except json.JSONDecodeError:
                            pass
                    if proc.poll() is not None:
                        break
                    time.sleep(0.2)
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
        server.shutdown()
        server.server_close()
        return list(Provider.order), err.read_text(), settled


def main():
    if not shutil.which("pi"):
        raise RuntimeError("pi executable is required for this integration test")

    # A — pi retries by itself, so the router must stay quiet at the boundary.
    order, log, settled = run(429, "retry")
    print(f"[429] requests: {order}")
    boundary = "failover continuation requested at the settle boundary" in log
    print(f"[429] boundary asked for a continuation: {boundary}")
    assert settled, "[429] the run never settled"
    assert order.count("dead") == 1, f"the dead model should be asked once, got {order}"
    assert "good" in order, f"the failover never reached the fallback: {order}"
    assert not boundary, (
        "[429] pi retried on its own, so the boundary must not queue a second turn: "
        "that duplicate is what made the fallback answer the same turn twice"
    )
    print("CONTINUATION PASS: a 429 that pi retries does not also get a queued follow-up")

    # B — pi does not retry, so the continuation has to come from the boundary.
    order, log, settled = run(402, "billing")
    print(f"[402] requests: {order}")
    boundary = "failover continuation requested at the settle boundary" in log
    print(f"[402] boundary asked for a continuation: {boundary}")
    assert settled, "[402] the run never settled"
    assert order.count("dead") == 1, f"pi was not expected to retry a 402: {order}"
    assert boundary, "[402] nothing asked for a continuation"
    assert order.count("good") == 1, f"the continuation must be exactly one request: {order}"
    print("CONTINUATION PASS: a 402 that pi does not retry still continues on the fallback")


if __name__ == "__main__":
    main()
