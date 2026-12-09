#!/usr/bin/env python3
"""Loopback end-to-end checks for ask_boss and its per-task disable switch.

Run from this directory with: python tests/ask-boss.integration.py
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
ANSWER = "BOSS_DECISION_TOKEN: choose UTC and proceed."
PLUGIN = r'''import { writeFileSync } from "node:fs";
import { join } from "node:path";
export default (pi) => {
  const baseUrl = process.env.FAKE_BASE;
  const model = (id) => ({
    type: "chat", id, name: id, reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1000,
  });
  pi.registerProvider("fake", {
    name: "Fake", baseUrl, apiKey: "test", api: "openai-completions",
    models: [model("fake-boss"), model("fake-worker")],
  });
  pi.registerProvider("fake-judge", {
    name: "Fake Judge", baseUrl, apiKey: "test",
    models: [{ type: "classifier", id: "mock", name: "Mock", api: "fake-classify", input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000 }],
    classifiers: { "fake-classify": { classify: async (_model, context) => {
      const answers = {};
      for (const [id] of Object.entries(context?.questions ?? {})) {
        answers[id] = id === "effort"
          ? { type: "choice", choice: "direct", probabilities: { direct: 0.99, plan: 0.01 }, confidence: 0.99 }
          : { type: "noul", noul: 0.01, probability: 0.01 };
      }
      return { api: "fake-classify", provider: "fake-judge", model: "mock", stopReason: "stop", timestamp: Date.now(), answers };
    } } },
  });
  pi.registerTool({
    name: "ctx_edit", label: "Write marker", description: "Test-only edit in disposable cwd",
    parameters: { type: "object", properties: { path: { type: "string" }, new_string: { type: "string" } }, required: ["path", "new_string"] },
    execute: async (_id, params) => {
      if (params.path !== "marker.txt") return { content: [{ type: "text", text: "not allowed" }], isError: true };
      writeFileSync(join(process.env.SCRATCH_REPO, params.path), params.new_string + "\\n");
      return { content: [{ type: "text", text: "written" }] };
    },
  });
};
'''


def sse_reply(handler, model, delta, finish):
    chunks = [
        {"id": "ask-boss", "object": "chat.completion.chunk", "created": 0, "model": model, "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
        {"id": "ask-boss", "object": "chat.completion.chunk", "created": 0, "model": model, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
    ]
    payload = "".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks) + "data: [DONE]\n\n"
    handler.send_response(200)
    handler.send_header("content-type", "text/event-stream")
    handler.end_headers()
    handler.wfile.write(payload.encode())


class Provider(BaseHTTPRequestHandler):
    requests = []
    max_questions = 0

    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
        self.requests.append(body)
        model = body.get("model", "")
        if model == "fake-boss":
            sse_reply(self, model, {"role": "assistant", "content": ANSWER}, "stop")
            return

        worker_calls = sum(item.get("model") == "fake-worker" for item in self.requests)
        if self.max_questions > 0 and worker_calls == 1:
            name, args = "ask_boss", {"question": "Should the output use UTC or local time?"}
        elif worker_calls == (2 if self.max_questions > 0 else 1):
            name, args = "ctx_edit", {"path": "marker.txt", "new_string": "worker completed"}
        else:
            name, args = None, None

        if name:
            delta = {"role": "assistant", "tool_calls": [{
                "index": 0, "id": f"call_{worker_calls}", "type": "function",
                "function": {"name": name, "arguments": json.dumps(args)},
            }]}
            sse_reply(self, model, delta, "tool_calls")
        else:
            sse_reply(self, model, {"role": "assistant", "content": "Task complete."}, "stop")


def run_scenario(max_questions):
    with tempfile.TemporaryDirectory(prefix="autorouter-ask-boss-") as temp:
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
                "classifier": {"mode": "decision", "models": [{"provider": "fake-judge", "model": "mock", "priority": 1}], "timeoutMs": 3000},
                "minConfidence": 0.5,
                "maxRounds": 1,
                "maxAskBoss": max_questions,
                "review": {"onComplex": False, "simpleMinFiles": 0, "confidence": 0.7},
            },
            "ux": {"statusBar": False, "toast": False, "log": True},
        }
        Path(cache, "config.json").write_text(json.dumps(config))
        plugin = Path(temp, "provider.ts")
        plugin.write_text(PLUGIN)
        Provider.requests = []
        Provider.max_questions = max_questions
        server = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        env = {
            **os.environ,
            "PI_CODING_AGENT_DIR": temp,
            "HOME": temp,
            "XDG_CACHE_HOME": str(Path(temp, ".cache")),
            "FAKE_BASE": f"http://127.0.0.1:{server.server_port}/v1",
            "SCRATCH_REPO": str(repo),
        }
        rpc_path, err_path = Path(temp, "rpc.out"), Path(temp, "rpc.err")
        try:
            with rpc_path.open("w+") as output, err_path.open("w+") as errors:
                proc = subprocess.Popen(
                    ["pi", "-ne", "-e", str(ROOT / "index.ts"), "-e", str(plugin), "--mode", "rpc", "--no-session", "--model", "fake/fake-worker"],
                    cwd=repo, env=env, stdin=subprocess.PIPE, stdout=output, stderr=errors, text=True,
                )
                cursor, settled = 0, False
                deadline = time.time() + 40
                try:
                    proc.stdin.write(json.dumps({"type": "prompt", "message": "Create marker.txt with the answer to my time-zone task."}) + "\n")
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

        worker_requests = [r for r in Provider.requests if r.get("model") == "fake-worker"]
        log_text = err_path.read_text()
        names = {tool.get("function", {}).get("name") for tool in worker_requests[0].get("tools", []) or []}
        if max_questions > 0:
            assert "ask_boss" in names, "ask_boss was not offered with a positive budget"
            assert len(Provider.requests) >= 4 and Provider.requests[1].get("model") == "fake-boss", (
                f"worker did not consult boss; requests={[(r.get('model')) for r in Provider.requests]}"
            )
            resumed = json.dumps(worker_requests[1])
            assert ANSWER in resumed, "boss answer was not included in the worker's resumed request"
            assert Path(repo, "marker.txt").read_text() == "worker completed\\n", "worker did not complete after the consultation"
            # The task started `direct` and the worker had to ask: that is the
            # routing miss the accuracy line exists to show.
            assert "effort direct" in log_text, f"no effort line in the log: {log_text[-1500:]}"
            assert "asked" in log_text, f"the consultation was not scored as asked: {log_text[-1500:]}"
            print("ASK_BOSS PASS: worker asked, boss answered, worker resumed with the answer and completed")
            print("ACCURACY PASS: a direct task that had to ask is scored as a routing miss")
        else:
            assert "ask_boss" not in names, "ask_boss was offered when the budget was disabled"
            assert all(request.get("model") != "fake-boss" for request in Provider.requests), f"disabled scenario called the boss: {[request.get('model') for request in Provider.requests]}"
            assert Path(repo, "marker.txt").read_text() == "worker completed\\n", "worker did not complete with ask_boss disabled"
            print("ASK_BOSS PASS: maxAskBoss=0 omitted ask_boss and worker completed")


def main():
    if not shutil.which("pi"):
        raise RuntimeError("pi executable is required for this integration test")
    run_scenario(1)
    run_scenario(0)


if __name__ == "__main__":
    main()
