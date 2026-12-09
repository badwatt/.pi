#!/usr/bin/env python3
"""A worker that produces nothing moves the chain instead of repeating itself.

Loopback only. The worker chain has two models; the first answers with plain text
and touches nothing, which is the silent no-op that used to be re-delegated to
the same model for ever.

(a) worker-a produces nothing: the router escalates to worker-b, which does the
    work — so the second model is asked and the task completes.
(b) A worker with no next model in its chain is not escalated: the run falls
    through to the ordinary review instead of inventing a model.

Run from this directory: python tests/noop-escalation.integration.py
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
  const model = (id) => ({
    type: "chat", id, name: id,
    input: ["text"], cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
    contextWindow: 8000, maxTokens: 1000,
  });
  pi.registerProvider("fake", {
    name: "Fake", baseUrl: process.env.FAKE_BASE, apiKey: "test", api: "openai-completions",
    models: [model("worker-a"), model("worker-b"), model("boss")],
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
  pi.registerTool({
    name: "write_marker", label: "Write marker", description: "Test-only write in disposable cwd",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    execute: async (_id, params) => {
      writeFileSync("marker.txt", params.text + "\\n");
      return { content: [{ type: "text", text: "written" }], isError: false };
    },
  });
};
'''


class Provider(BaseHTTPRequestHandler):
    requests = []
    served = {}
    # Which models answer with plain text and touch nothing.
    silent = {"worker-a"}

    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
        model = body.get("model", "")
        Provider.requests.append(model)
        done = Provider.served.get(model, 0)
        Provider.served[model] = done + 1

        if model in Provider.silent:
            delta, finish = {"role": "assistant", "content": "nothing to do here"}, "stop"
        elif model == "worker-b" and done == 0:
            delta = {"role": "assistant", "tool_calls": [{
                "index": 0, "id": "marker", "type": "function",
                "function": {"name": "write_marker", "arguments": json.dumps({"text": "worker-b"})},
            }]}
            finish = "tool_calls"
        elif model == "boss" and done == 0:
            delta = {"role": "assistant", "tool_calls": [{
                "index": 0, "id": "answer", "type": "function",
                "function": {"name": "answer_here", "arguments": json.dumps({"reason": "reviewed"})},
            }]}
            finish = "tool_calls"
        else:
            delta, finish = {"role": "assistant", "content": "done"}, "stop"

        chunks = [
            {"id": "noop", "object": "chat.completion.chunk", "created": 0, "model": model,
             "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {"id": "noop", "object": "chat.completion.chunk", "created": 0, "model": model,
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


def run_scenario(with_fallback, expect_escalation):
    with tempfile.TemporaryDirectory(prefix="autorouter-noop-") as temp:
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
        chain = [{"provider": "fake", "model": "worker-a", "priority": 1}]
        if with_fallback:
            chain.append({"provider": "fake", "model": "worker-b", "priority": 2})
        config = {
            "enabled": True,
            "boss": {"models": [{"provider": "fake", "model": "boss", "priority": 1}]},
            "worker": {"models": chain},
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
                     "--mode", "rpc", "--no-session", "--model", "fake/worker-a"],
                    cwd=repo, env=env, stdin=subprocess.PIPE, stdout=output, stderr=errors, text=True,
                )
                try:
                    _, settled = send_prompt(proc, output, 0, "use write_marker to create marker.txt", time.time() + 60)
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
        assert "worker-a" in served, f"the first worker never ran; served={served}"
        if expect_escalation:
            assert "worker-b" in served, f"the chain did not escalate; served={served}"
            assert "escalating to worker-b" in log_text, f"the escalation was not logged; stderr: {log_text[-2000:]}"
            assert Path(repo, "marker.txt").exists(), "the escalated worker never wrote anything"
            print("NOOP PASS: silent worker escalated to the next model, which did the work")
        else:
            assert "worker-b" not in served, f"a model outside the chain was asked; served={served}"
            assert "escalating to" not in log_text, f"an escalation happened with no next model; stderr: {log_text[-2000:]}"
            print("NOOP PASS: no next model — no escalation, the review path ran instead")


def main():
    if not shutil.which("pi"):
        raise RuntimeError("pi executable is required for this integration test")
    run_scenario(with_fallback=True, expect_escalation=True)
    run_scenario(with_fallback=False, expect_escalation=False)


if __name__ == "__main__":
    main()
