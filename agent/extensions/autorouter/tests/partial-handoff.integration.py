#!/usr/bin/env python3
"""A worker that reports unverified work gets it reviewed as a gap, not as a diff.

Loopback only: a fake provider drives the worker to `report_partial` and then
answers the review, so the whole path is observable end to end.

(a) The worker reports two unrun checks: the review turn happens, the reviewer is
    told they are unverified, and the review prompt carries them verbatim.
(b) A worker that reports nothing keeps the ordinary change-review path: the
    word "unverified" never reaches the reviewer, so the state is not sticky.

Run from this directory: python tests/partial-handoff.integration.py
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
    models: [model("worker"), model("boss")],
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
  // A check that runs and fails without changing anything: the case that made the
  // router skip the review and drop the partial report.
  pi.registerTool({
    name: "run_check", label: "Run check", description: "Test-only no-op check",
    parameters: { type: "object", properties: {}, required: [] },
    execute: async () => ({ content: [{ type: "text", text: "npm: command not found" }], isError: false }),
  });
};
'''


class Provider(BaseHTTPRequestHandler):
    requests = []
    served = {}
    report_partial = True
    # When set, the worker runs a check that changes nothing BEFORE reporting.
    run_check_first = False

    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
        Provider.requests.append(body)
        model = body.get("model", "")
        done = Provider.served.get(model, 0)
        Provider.served[model] = done + 1

        if model == "worker" and Provider.run_check_first and done == 0:
            delta = {"role": "assistant", "tool_calls": [{
                "index": 0, "id": "check", "type": "function",
                "function": {"name": "run_check", "arguments": json.dumps({})},
            }]}
            finish = "tool_calls"
        elif model == "worker" and Provider.report_partial and done == (1 if Provider.run_check_first else 0):
            delta = {"role": "assistant", "tool_calls": [{
                "index": 0, "id": "partial", "type": "function",
                "function": {"name": "report_partial", "arguments": json.dumps({
                    "reason": "npm is not installed in this environment",
                    "unverified": ["npm test", "npm run build"],
                })},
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
            {"id": "partial", "object": "chat.completion.chunk", "created": 0, "model": model,
             "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {"id": "partial", "object": "chat.completion.chunk", "created": 0, "model": model,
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


def review_prompts():
    """System prompts sent to the boss, i.e. every review request."""
    out = []
    for body in Provider.requests:
        if body.get("model") != "boss":
            continue
        for message in body.get("messages", []):
            if message.get("role") == "system":
                out.append(message.get("content") or "")
    return out


def run_scenario(report_partial, run_check_first=False):
    with tempfile.TemporaryDirectory(prefix="autorouter-partial-") as temp:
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
        Provider.report_partial = report_partial
        Provider.run_check_first = run_check_first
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
                    _, settled = send_prompt(proc, output, 0, "write nothing, just report", time.time() + 60)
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
        prompts = " ".join(review_prompts())
        if report_partial:
            assert "npm is not installed" in prompts, (
                f"the review did not carry the partial reason; prompts: {prompts[-2000:]}"
            )
            assert "npm test" in prompts and "npm run build" in prompts, (
                f"the unrun checks were not named to the reviewer; prompts: {prompts[-2000:]}"
            )
            assert "NOT run" in prompts or "unverified" in prompts, (
                "the reviewer was not told the checks are unverified"
            )
            assert "unverified work" in prompts.lower(), (
                f"the partial review instruction did not run; prompts: {prompts[-2000:]}"
            )
            if run_check_first:
                print("PARTIAL PASS: a check ran and changed nothing — the gap was still reviewed")
            else:
                print("PARTIAL PASS: unverified work reviewed as a gap, unrun checks named")
        else:
            assert "npm is not installed" not in prompts, "a stale partial report leaked into the next review"
            print("PARTIAL PASS: a worker that reports nothing keeps the ordinary review")


def main():
    if not shutil.which("pi"):
        raise RuntimeError("pi executable is required for this integration test")
    run_scenario(report_partial=True)
    run_scenario(report_partial=False)
    # The case that used to be dropped: a check ran, changed nothing, and the
    # worker then reported the gap. The commands-only shortcut must not swallow it.
    run_scenario(report_partial=True, run_check_first=True)


if __name__ == "__main__":
    main()
