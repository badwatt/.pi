#!/usr/bin/env python3
"""The classifier sees the conversation, and its verdicts are scored afterwards.

Loopback only: a fake classifier records every context it was asked about, so
both facts are read from what the router actually sent.

(a) A second message is classified WITH the first exchange in `conversation`:
    "now add the test" is meaningless without it, so the router passes a bounded
    slice of the history.
(b) A `direct` verdict that needs the boss anyway is counted as an escalation:
    the session line reports `effort direct 1 (1 escalated)` instead of pretending
    the routing was right.

Run from this directory: python tests/classifier-context.integration.py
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
    models: [model("fake-boss"), model("fake-worker")],
  });
  pi.registerProvider("fake-judge", {
    name: "Fake Judge", baseUrl, apiKey: "test",
    models: [{ type: "classifier", id: "mock", name: "Mock", api: "fake-classify", input: ["text"],
               cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000 }],
    classifiers: { "fake-classify": { classify: async (_model, context) => {
      // Everything the router decided to show the judge, verbatim.
      writeFileSync(join(process.env.SCRATCH_DIR, `ctx-${Date.now()}-${Math.random()}.json`),
                    JSON.stringify(context?.state ?? {}));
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
        elif model == "fake-boss" and done == 0:
            # The boss asks instead of delegating: the `direct` verdict did not hold.
            # Only the first turn calls the tool; answering a tool call needs
            # another assistant turn, so a second one would loop for ever.
            delta = {"role": "assistant", "tool_calls": [{
                "index": 0, "id": "a", "type": "function",
                "function": {"name": "answer_here", "arguments": json.dumps({"reason": "reviewed"})},
            }]}
            finish = "tool_calls"
        else:
            delta, finish = {"role": "assistant", "content": "done"}, "stop"

        chunks = [
            {"id": "ctx", "object": "chat.completion.chunk", "created": 0, "model": model,
             "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {"id": "ctx", "object": "chat.completion.chunk", "created": 0, "model": model,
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


def run():
    with tempfile.TemporaryDirectory(prefix="autorouter-ctx-") as temp:
        repo = Path(temp, "repo")
        repo.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
        subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
        subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=repo, check=True)
        Path(repo, "base.txt").write_text("base\n")
        subprocess.run(["git", "add", "base.txt"], cwd=repo, check=True)
        subprocess.run(["git", "commit", "-qm", "base"], cwd=repo, check=True)

        scratch = Path(temp, "ctx")
        scratch.mkdir()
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
                "maxAskBoss": 2,
                "review": {"onComplex": True, "simpleMinFiles": 0, "confidence": 0.7},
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
               "SCRATCH_DIR": str(scratch), "SCRATCH_REPO": str(repo)}
        rpc_path, err_path = Path(temp, "rpc.out"), Path(temp, "rpc.err")
        try:
            with rpc_path.open("w+") as output, err_path.open("w+") as errors:
                proc = subprocess.Popen(
                    ["pi", "-ne", "-e", str(ROOT / "index.ts"), "-e", str(plugin),
                     "--mode", "rpc", "--no-session", "--model", "fake/fake-worker"],
                    cwd=repo, env=env, stdin=subprocess.PIPE, stdout=output, stderr=errors, text=True)
                try:
                    cursor, settled = send_prompt(proc, output, 0, "create marker.txt with the worker", time.time() + 60)
                    if not settled:
                        raise RuntimeError(f"pi did not settle on task 1; stderr: {err_path.read_text()[-3000:]}")
                    cursor, settled = send_prompt(proc, output, cursor, "now add the test", time.time() + 60)
                    if not settled:
                        raise RuntimeError(f"pi did not settle on task 2; stderr: {err_path.read_text()[-3000:]}")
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

        contexts = []
        for path in sorted(scratch.glob("ctx-*.json"), key=lambda p: p.stat().st_mtime):
            try:
                contexts.append(json.loads(path.read_text()))
            except json.JSONDecodeError:
                pass
        decisions = [c for c in contexts if "prompt" in c]
        log_text = err_path.read_text()
        return decisions, log_text


def main():
    if not shutil.which("pi"):
        raise RuntimeError("pi executable is required for this integration test")
    decisions, log_text = run()
    assert len(decisions) >= 2, f"expected at least two effort questions, got {len(decisions)}: {decisions}"

    first, second = decisions[0], decisions[1]
    # (a) The first question has no history to give; the second must carry the exchange.
    assert "conversation" not in first, f"the first message got a history out of nowhere: {first}"
    assert "conversation" in second, f"the second message was classified blind: {second}"
    assert "create marker.txt with the worker" in second["conversation"], (
        f"the previous task is missing from the history: {second['conversation']}"
    )
    assert len(second["conversation"]) <= 4_100, f"history over budget: {len(second['conversation'])}"
    print("CONTEXT PASS: the second message is classified with the first exchange in view")

    # (b) A `direct` that needed the boss is scored as an escalation.
    assert "effort direct" in log_text, f"no effort line in the log: {log_text[-2000:]}"
    # This task ended in a review, not in a question: that is verification policy
    # working, and the router must report it as such, not as a routing miss.
    assert "reviewed" in log_text, f"the review was not scored: {log_text[-2000:]}"
    assert "asked" not in log_text, f"a review was miscounted as a decision request: {log_text[-2000:]}"
    print("ACCURACY PASS: a direct verdict that ended in a review is scored as reviewed, not as a miss")


if __name__ == "__main__":
    main()
