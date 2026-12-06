#!/usr/bin/env python3
"""Loopback-only end-to-end check of the boss's actual review request.

Run from this directory with: python tests/review-scope.integration.py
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
PLUGIN = r'''import { writeFileSync } from "node:fs";
import { join } from "node:path";
export default (pi) => {
  const baseUrl = process.env.FAKE_BASE;
  const model = (id) => ({ type: "chat", id, name: id, reasoning: true, thinkingLevelMap: { off: null, low: "low", high: "high" }, compat: { supportsReasoningEffort: true, thinkingFormat: "openai" }, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1000 });
  pi.registerProvider("fake", { name: "Fake", baseUrl, apiKey: "x", api: "openai-completions", models: [model("fake-boss"), model("fake-worker")] });
  pi.registerProvider("fake-judge", {
    name: "Fake Judge", baseUrl, apiKey: "x",
    models: [{ type: "classifier", id: "mock", name: "Mock", api: "fake-classify", input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000 }],
    classifiers: { "fake-classify": { classify: async (_model, context) => {
      const answers = {};
      for (const [id] of Object.entries(context?.questions ?? {})) {
        if (id === "effort") answers[id] = { type: "choice", choice: "plan", probabilities: { plan: 0.99 }, confidence: 0.99 };
        else { const probability = id === "review" ? 0.99 : 0.95; answers[id] = { type: "noul", noul: probability, probability }; }
      }
      return { api: "fake-classify", provider: "fake-judge", model: "mock", stopReason: "stop", timestamp: Date.now(), answers };
    } } },
  });
  pi.registerTool({
    name: "ctx_edit", label: "Fake ctx_edit", description: "Test-only edit in a disposable repository",
    parameters: { type: "object", properties: { path: { type: "string" }, new_string: { type: "string" } }, required: ["path", "new_string"] },
    execute: async (_id, params) => {
      if (params?.path !== "worker.txt" || params?.new_string !== "WORKER_CHANGE_MARKER") return { content: [{ type: "text", text: "not allowed" }], isError: true };
      writeFileSync(join(process.env.SCRATCH_REPO, "worker.txt"), params.new_string + "\\n");
      return { content: [{ type: "text", text: "written" }] };
    },
  });
};
'''


class Provider(BaseHTTPRequestHandler):
    requests = []
    repo = ""

    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
        self.requests.append(body)
        n = len(self.requests)
        model = body.get("model", "")
        if n == 1:
            # The task-start snapshot runs before this first model request.
            time.sleep(0.25)
            Path(self.repo, "concurrent.txt").write_text("CONCURRENT_UNRELATED_MARKER")
            Path(self.repo, "config").mkdir()
            Path(self.repo, "config", ".env.local").write_text("NESTED_SENSITIVE_MARKER")
            tool, args = "delegate_to_worker", {"task": "Edit worker.txt using ctx_edit."}
        elif model == "fake-worker" and n == 2:
            tool, args = "ctx_edit", {"path": "worker.txt", "new_string": "WORKER_CHANGE_MARKER"}
        elif model == "fake-worker" and n == 3:
            # Add evidence directly on disk, never in the provider request/tool arguments.
            Path(self.repo, "worker.txt").write_text("WORKER_CHANGE_MARKER\\nTASK_DISK_ONLY_MARKER\\n")
            tool, args = None, None
        elif model == "fake-boss" and n == 4:
            # Reject the changes and delegate a correction that makes no progress.
            tool, args = "delegate_to_worker", {"task": "Correct the reviewed changes and verify them."}
        else:
            tool, args = None, None

        if tool:
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": f"call_{n}", "type": "function", "function": {"name": tool, "arguments": json.dumps(args)}}]}
            finish = "tool_calls"
        else:
            delta, finish = {"role": "assistant", "content": "done"}, "stop"
        chunks = [
            {"id": "smoke", "object": "chat.completion.chunk", "created": 0, "model": model, "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {"id": "smoke", "object": "chat.completion.chunk", "created": 0, "model": model, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
        ]
        output = "".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks) + "data: [DONE]\n\n"
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        self.wfile.write(output.encode())


def main():
    if not shutil.which("pi"):
        raise RuntimeError("pi executable is required for this integration test")
    with tempfile.TemporaryDirectory(prefix="autorouter-review-scope-") as temp:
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
            "boss": {"models": [{"provider": "fake", "model": "fake-boss", "priority": 1, "thinkingLevel": "low"}]},
            "worker": {"models": [{"provider": "fake", "model": "fake-worker", "priority": 1, "thinkingLevel": "high"}]},
            "routing": {
                "classifier": {"mode": "decision", "models": [{"provider": "fake-judge", "model": "mock", "priority": 1}], "timeoutMs": 3000},
                "minConfidence": 0.5,
                "maxRounds": 2,
                "review": {"onComplex": True, "confidence": 0.7},
            },
            "ux": {"statusBar": False, "toast": False, "log": True},
        }
        Path(cache, "config.json").write_text(json.dumps(config))
        plugin = Path(temp, "provider.ts")
        plugin.write_text(PLUGIN)
        Provider.requests = []
        Provider.repo = str(repo)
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
                cursor = 0
                settled = False
                deadline = time.time() + 30
                try:
                    proc.stdin.write(json.dumps({"type": "prompt", "message": "COMPLEX edit worker.txt"}) + "\n")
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
                        raise RuntimeError(f"Pi did not settle; stderr: {err_path.read_text()[-2000:]}")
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

        assert len(Provider.requests) == 5, f"expected a review and one no-op correction attempt; got {len(Provider.requests)} requests"
        assert Provider.requests[0].get("model") == "fake-boss" and Provider.requests[0].get("reasoning_effort") == "low", "boss request did not send its configured effort"
        assert Provider.requests[1].get("model") == "fake-worker" and Provider.requests[1].get("reasoning_effort") == "high", "worker request did not send its configured effort"
        review = Provider.requests[3]
        assert review.get("model") == "fake-boss", "review was not sent to the configured boss model"
        review_wire = json.dumps(review)
        assert "Role: BOSS (review the changes)" in review_wire, "request did not use the boss review role"
        earlier_requests = json.dumps(Provider.requests[:3])
        assert "TASK_DISK_ONLY_MARKER" not in earlier_requests, "disk-only marker leaked into prior arguments or conversation"
        assert "TASK_DISK_ONLY_MARKER" in review_wire, "boss review request omitted disk-only file content"
        assert "WORKER_CHANGE_MARKER" in review_wire, "boss review request omitted the worker edit"
        assert "CONCURRENT_UNRELATED_MARKER" not in review_wire, "boss review request leaked unrelated concurrent content"
        assert "NESTED_SENSITIVE_MARKER" not in review_wire, "boss review request leaked nested .env content"
        log = err_path.read_text()
        assert "correction made no verifiable progress; task remains unresolved and was not accepted" in log, "no-op correction was not explicitly reported as unresolved"
        print("INTEGRATION PASS: review is scoped; a rejected no-op correction stops as unresolved")


if __name__ == "__main__":
    main()
