#!/usr/bin/env python3
"""Loopback end-to-end check of per-entry effort after a real Pi failover.

Run from this directory with: python tests/effort-failover.integration.py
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
export default (pi) => {
  const baseUrl = process.env.FAKE_BASE;
  const model = (id) => ({
    type: "chat", id, name: id, reasoning: true,
    thinkingLevelMap: { off: null, low: "low", medium: "medium", high: "high" },
    compat: { supportsReasoningEffort: true, thinkingFormat: "openai" },
    input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8000, maxTokens: 1000,
  });
  pi.registerProvider("fake", {
    name: "Fake", baseUrl, apiKey: "test", api: "openai-completions",
    models: [model("worker-primary"), model("worker-fallback"), model("fake-boss")],
  });
  pi.registerProvider("fake-judge", {
    name: "Fake Judge", baseUrl, apiKey: "test",
    models: [{ type: "classifier", id: "mock", name: "Mock", api: "fake-classify", input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000 }],
    classifiers: { "fake-classify": { classify: async (_model, context) => {
      const answers = {};
      for (const [id] of Object.entries(context?.questions ?? {})) {
        answers[id] = id === "effort"
          ? { type: "choice", choice: "direct", probabilities: { direct: 0.99, plan: 0.01 }, confidence: 0.99 }
          : { type: "noul", noul: 0.99, probability: 0.99 };
      }
      return { api: "fake-classify", provider: "fake-judge", model: "mock", stopReason: "stop", timestamp: Date.now(), answers };
    } } },
  });
  pi.registerTool({
    name: "write_marker", label: "Write marker", description: "Test-only write in disposable cwd",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    execute: async (_id, params) => {
      writeFileSync("marker.txt", params.text + "\\n");
      return { content: [{ type: "text", text: "written" }] };
    },
  });
  pi.on("session_start", () => pi.setThinkingLevel("medium"));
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
        if model == "worker-primary":
            self.send_response(429)
            self.send_header("content-type", "application/json")
            payload = json.dumps({"error": {"message": "rate_limit_error: test primary unavailable"}}).encode()
            self.send_header("content-length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return

        calls = sum(req.get("model") == "worker-fallback" for req in self.requests)
        if model == "worker-fallback" and calls == 1:
            delta = {"role": "assistant", "tool_calls": [{
                "index": 0, "id": "write-marker", "type": "function",
                "function": {"name": "write_marker", "arguments": json.dumps({"text": "fallback ran"})},
            }]}
            finish = "tool_calls"
        else:
            delta, finish = {"role": "assistant", "content": "completed"}, "stop"
        chunks = [
            {"id": "effort", "object": "chat.completion.chunk", "created": 0, "model": model, "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {"id": "effort", "object": "chat.completion.chunk", "created": 0, "model": model, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
        ]
        payload = "".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks) + "data: [DONE]\n\n"
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        self.wfile.write(payload.encode())


def run_scenario(configured_fallback_effort):
    with tempfile.TemporaryDirectory(prefix="autorouter-effort-failover-") as temp:
        repo = Path(temp, "repo")
        repo.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
        subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
        subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=repo, check=True)
        Path(repo, "base.txt").write_text("base\\n")
        subprocess.run(["git", "add", "base.txt"], cwd=repo, check=True)
        subprocess.run(["git", "commit", "-qm", "base"], cwd=repo, check=True)

        cache = Path(temp, ".cache", ".pi", "autorouter")
        cache.mkdir(parents=True)
        fallback = {"provider": "fake", "model": "worker-fallback", "priority": 2}
        if configured_fallback_effort is not None:
            fallback["thinkingLevel"] = configured_fallback_effort
        config = {
            "enabled": True,
            "boss": {"models": [{"provider": "fake", "model": "fake-boss", "priority": 1}]},
            "worker": {"models": [
                {"provider": "fake", "model": "worker-primary", "priority": 1, "thinkingLevel": "high"},
                fallback,
            ]},
            "routing": {
                "classifier": {"mode": "decision", "models": [{"provider": "fake-judge", "model": "mock", "priority": 1}], "timeoutMs": 3000},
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
                    ["pi", "-ne", "-e", str(ROOT / "index.ts"), "-e", str(plugin), "--mode", "rpc", "--no-session", "--model", "fake/worker-primary"],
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

        primary = [r for r in Provider.requests if r.get("model") == "worker-primary"]
        fallback_requests = [r for r in Provider.requests if r.get("model") == "worker-fallback"]
        assert primary, f"primary was never attempted; requests={Provider.requests}"
        assert fallback_requests, f"429 did not fail over; stderr: {err_path.read_text()[-3000:]}"
        assert primary[0].get("reasoning_effort") == "high", "primary did not receive configured high"
        expected = configured_fallback_effort or "medium"
        assert fallback_requests[0].get("reasoning_effort") == expected, (
            f"fallback expected {expected}, got {fallback_requests[0].get('reasoning_effort')}"
        )
        assert Path(repo, "marker.txt").read_text() == "fallback ran\\n", "worker did not complete on fallback"
        print(f"FAILOVER PASS: fallback effort={expected}")


def main():
    if not shutil.which("pi"):
        raise RuntimeError("pi executable is required for this integration test")
    run_scenario("low")
    run_scenario(None)


if __name__ == "__main__":
    main()
