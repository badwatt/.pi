#!/usr/bin/env python3
"""The optional `reviewer` chain, end to end.

Loopback only: a fake provider answers every model, so the only thing that
decides who served a review is the router's own choice.

(a) A configured reviewer takes the review turn: the review request goes to
    `cheap-reviewer` and the boss model is never asked.
(b) A configured reviewer with nothing usable in it skips the review: no boss
    review happens, the log says so, and the task still ends.

Run from this directory: python tests/reviewer-chain.integration.py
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
export default function (pi) {
  const model = (id) => ({
    type: "chat", id, name: id,
    input: ["text"], cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
    contextWindow: 8000, maxTokens: 1000,
  });
  pi.registerProvider("fake", {
    name: "Fake", baseUrl: process.env.FAKE_BASE, apiKey: "test", api: "openai-completions",
    models: [model("worker"), model("boss"), model("cheap-reviewer")],
  });
  pi.registerProvider("fake-judge", {
    name: "Fake Judge", baseUrl: process.env.FAKE_BASE, apiKey: "test",
    models: [{ type: "classifier", id: "mock", name: "Mock", api: "fake-classify", input: ["text"],
               cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000 }],
    classifiers: { "fake-classify": { classify: async (_model, context) => {
      const answers = {};
      for (const [id] of Object.entries(context?.questions ?? {})) {
        answers[id] = id === "effort"
          ? { type: "choice", choice: "direct", probabilities: { direct: 0.99, plan: 0.01 }, confidence: 0.99 }
          : { type: "noul", noul: 0.99, probability: 0.99 };
      }
      return { api: "fake-classify", provider: "fake-judge", model: "mock", stopReason: "stop",
               timestamp: Date.now(), answers };
    } } },
  });
};
'''


class Provider(BaseHTTPRequestHandler):
    requests = []
    served = {}

    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
        Provider.requests.append(body.get("model", ""))
        model = body.get("model", "")
        # A review turn must close with answer_here; the worker only has to
        # finish, and finishing without touching a file is what asks for a
        # change review in the first place. Answering a tool call needs another
        # assistant turn, so only the FIRST answer runs the tool — otherwise the
        # fake reviewer calls answer_here forever.
        done = Provider.served.get(model, 0)
        Provider.served[model] = done + 1
        if model in ("boss", "cheap-reviewer") and done == 0:
            delta = {"role": "assistant", "tool_calls": [{
                "index": 0, "id": "answer", "type": "function",
                "function": {"name": "answer_here", "arguments": json.dumps({"reason": "reviewed"})},
            }]}
            finish = "tool_calls"
        else:
            delta, finish = {"role": "assistant", "content": "nothing to change"}, "stop"
        chunks = [
            {"id": "reviewer", "object": "chat.completion.chunk", "created": 0, "model": model,
             "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {"id": "reviewer", "object": "chat.completion.chunk", "created": 0, "model": model,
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


def run_scenario(reviewer_models, expect_reviewer):
    with tempfile.TemporaryDirectory(prefix="autorouter-reviewer-") as temp:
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
            "boss": {"models": [{"provider": "fake", "model": "boss", "priority": 1}]},
            "worker": {"models": [{"provider": "fake", "model": "worker", "priority": 1}]},
            "reviewer": {"models": reviewer_models},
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
        Provider.requests = []
        Provider.served = {}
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
                     "--mode", "rpc", "--no-session", "--model", "fake/worker"],
                    cwd=repo, env=env, stdin=subprocess.PIPE, stdout=output, stderr=errors, text=True,
                )
                try:
                    cursor, settled = send_prompt(
                        proc, output, 0, "say nothing and change nothing", time.time() + 60
                    )
                    if not settled:
                        raise RuntimeError(f"pi did not settle; stderr: {err_path.read_text()[-3000:]}")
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

        log_text = err_path.read_text()
        served = list(Provider.requests)
        assert "worker" in served, f"the worker never ran; served={served}"

        if expect_reviewer:
            assert "cheap-reviewer" in served, f"the reviewer did not take the review; served={served}"
            assert "boss" not in served, f"the boss was asked although a reviewer was configured; served={served}"
            print("REVIEWER PASS: configured reviewer took the review, boss untouched")
        else:
            assert "boss" not in served, f"the boss was substituted for the unusable reviewer; served={served}"
            assert "cheap-reviewer" not in served, f"an unusable reviewer was asked anyway; served={served}"
            assert "reviewer unavailable — review not run" in log_text, (
                f"the skip was not logged; stderr: {log_text[-3000:]}"
            )
            print("REVIEWER PASS: unusable reviewer skipped the review, boss never substituted")


def main():
    if not shutil.which("pi"):
        raise RuntimeError("pi executable is required for this integration test")
    run_scenario([{"provider": "fake", "model": "cheap-reviewer", "priority": 1}], expect_reviewer=True)
    # Configured but not in the session catalog: nothing usable to review on.
    run_scenario([{"provider": "fake", "model": "missing-reviewer", "priority": 1}], expect_reviewer=False)


if __name__ == "__main__":
    main()
