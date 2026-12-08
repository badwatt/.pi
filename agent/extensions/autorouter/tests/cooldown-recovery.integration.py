#!/usr/bin/env python3
"""A benched model is probed only when the whole chain is benched — and then a
2xx takes it off the bench.

Loopback only: a fake provider answers 429 while `Provider.broken` is set and
200 afterwards, so both paths after a rate wall can be observed end to end with
two prompts in the same session.

(a) Single-model worker chain: after the 429 the only model is benched, so the
    next task probes it (`every model is benched — probing … early`). It answers,
    `after_provider_response` clears the bench, and the task completes.
(b) Worker chain with a fallback: the fallback takes over and the benched model
    is not asked again — a probe is a last resort, not a rotation.

Run from this directory: python tests/cooldown-recovery.integration.py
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
    models: [model(process.env.PRIMARY), model(process.env.FALLBACK), model("fake-boss")],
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
      return { content: [{ type: "text", text: "written" }], isError: false };
    },
  });
};
'''


class Provider(BaseHTTPRequestHandler):
    requests = []
    served = {}
    primary = "worker-primary"
    fallback = "worker-fallback"
    # Flipped by the harness between the two prompts.
    broken = True

    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
        self.requests.append(body)
        model = body.get("model", "")

        if model == Provider.primary and Provider.broken:
            payload = json.dumps({"error": {"message": "rate_limit_error: bench me"}}).encode()
            self.send_response(429)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return

        # The first answer a model gives runs the tool; later ones close the turn,
        # so a run ends instead of looping. The boss delegates on its first turn so
        # the plan path never stalls the scenario.
        done = Provider.served.get(model, 0)
        Provider.served[model] = done + 1
        if model == "fake-boss":
            delta = {"role": "assistant", "tool_calls": [{
                "index": 0, "id": "delegate", "type": "function",
                "function": {"name": "delegate_to_worker",
                             "arguments": json.dumps({"task": "Use write_marker to create marker.txt."})},
            }]}
            finish = "tool_calls"
        elif done == 0:
            delta = {"role": "assistant", "tool_calls": [{
                "index": 0, "id": f"write-marker-{model}", "type": "function",
                "function": {"name": "write_marker", "arguments": json.dumps({"text": model})},
            }]}
            finish = "tool_calls"
        else:
            delta, finish = {"role": "assistant", "content": "completed"}, "stop"
        chunks = [
            {"id": "cooldown", "object": "chat.completion.chunk", "created": 0, "model": model,
             "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {"id": "cooldown", "object": "chat.completion.chunk", "created": 0, "model": model,
             "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
        ]
        payload = "".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks) + "data: [DONE]\n\n"
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        self.wfile.write(payload.encode())


def send_prompt(proc, output, cursor, message, deadline):
    """Send one prompt and wait for the run to settle."""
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


def run_scenario(with_fallback, expect_probe):
    primary, fallback = "worker-primary", "worker-fallback"
    Provider.primary, Provider.fallback = primary, fallback
    Provider.broken = True
    with tempfile.TemporaryDirectory(prefix="autorouter-cooldown-") as temp:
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
        worker_chain = [{"provider": "fake", "model": primary, "priority": 1}]
        if with_fallback:
            worker_chain.append({"provider": "fake", "model": fallback, "priority": 2})
        config = {
            "enabled": True,
            # A boss of its own: sharing the worker's model would put the probe on
            # the other role and blur what this scenario measures.
            "boss": {"models": [{"provider": "fake", "model": "fake-boss", "priority": 1}]},
            "worker": {"models": worker_chain},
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
            "PRIMARY": primary,
            "FALLBACK": fallback,
        }
        rpc_path, err_path = Path(temp, "rpc.out"), Path(temp, "rpc.err")
        try:
            with rpc_path.open("w+") as output, err_path.open("w+") as errors:
                proc = subprocess.Popen(
                    ["pi", "-ne", "-e", str(ROOT / "index.ts"), "-e", str(plugin),
                     "--mode", "rpc", "--no-session", "--model", f"fake/{primary}"],
                    cwd=repo, env=env, stdin=subprocess.PIPE, stdout=output, stderr=errors, text=True,
                )
                cursor = 0
                try:
                    # Task 1: the primary is rate-limited, so the router benches it.
                    cursor, settled = send_prompt(
                        proc, output, cursor, "Use write_marker to create marker.txt.", time.time() + 60
                    )
                    if not settled:
                        raise RuntimeError(f"Pi did not settle on task 1; stderr: {err_path.read_text()[-3000:]}")
                    after_first = len(Provider.requests)

                    # The provider recovers, but the bench is still on the clock.
                    Provider.broken = False

                    # Task 2: who serves it decides whether a probe happened.
                    cursor, settled = send_prompt(
                        proc, output, cursor, "Use write_marker again.", time.time() + 60
                    )
                    if not settled:
                        raise RuntimeError(f"Pi did not settle on task 2; stderr: {err_path.read_text()[-3000:]}")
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
        first = [r.get("model") for r in Provider.requests[:after_first]]
        second = [r.get("model") for r in Provider.requests[after_first:]]
        assert first and first[0] == primary, f"task 1 did not start on the primary; requests={first}"
        assert "failed (429)" in log_text, f"the 429 never benched anything; stderr: {log_text[-2000:]}"

        if expect_probe:
            # The only model is benched, so task 2 asks it anyway, and it answers.
            assert second and second[0] == primary, f"task 2 did not probe the benched model; requests={second}"
            assert "every model is benched — probing" in log_text, (
                f"the probe was not logged; stderr: {log_text[-2000:]}"
            )
            assert f"{primary} answered — cooldown cleared" in log_text, (
                f"a 2xx during the cooldown did not clear the bench; stderr: {log_text[-2000:]}"
            )
            print("COOLDOWN PASS: whole chain benched → probed, answered, bench cleared")
        else:
            # A fallback exists, so the benched model is never asked again: no
            # probe, no early clearing. Its bench waits for the clock.
            assert fallback in second, f"the fallback did not take task 2; requests={second}"
            assert primary not in second, f"a benched model was asked while a fallback existed; requests={second}"
            assert "every model is benched" not in log_text, (
                f"a probe happened although the chain had a usable model; stderr: {log_text[-2000:]}"
            )
            assert f"{primary} answered — cooldown cleared" not in log_text, (
                f"nothing contacted {primary}, so nothing could clear it; stderr: {log_text[-2000:]}"
            )
            print("COOLDOWN PASS: fallback available → benched model not asked, bench waits for the clock")


def main():
    if not shutil.which("pi"):
        raise RuntimeError("pi executable is required for this integration test")
    which = os.environ.get("COOLDOWN_SCENARIO", "both")
    if which in ("both", "b"):
        run_scenario(with_fallback=True, expect_probe=False)
    if which in ("both", "a"):
        run_scenario(with_fallback=False, expect_probe=True)


if __name__ == "__main__":
    main()
