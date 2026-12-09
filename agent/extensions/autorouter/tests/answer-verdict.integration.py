#!/usr/bin/env python3
"""A question is answered, not planned and not executed.

Loopback only. The fake classifier answers `answer` for a question and `direct`
for a work request, so what the router does with each is observable end to end.

(a) A question: the boss answers it and the WORKER is never asked. Before this,
    the classifier had to call a question a plan, and every question paid a
    planning turn with no work behind it.
(b) A work request still starts on the worker, so the new verdict did not swallow
    the normal path.

Run from this directory: python tests/answer-verdict.integration.py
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

QUESTION = "why does the footer hide the model"
WORK = "create marker.txt with the worker"
CONSULT = "explain the footer and fix the typo it shows"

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
      const prompt = String(context?.state?.prompt ?? "");
      // The question asks for information; the other request asks for work.
      const choice = prompt.startsWith("why") || prompt.startsWith("explain") ? "answer" : "direct";
      writeFileSync(join(process.env.SCRATCH_DIR, `choice-${choice}-${Date.now()}.txt`), prompt);
      return {
        api: "fake-classify", provider: "fake-judge", model: "mock", stopReason: "stop",
        timestamp: Date.now(),
        answers: { effort: { type: "choice", choice, probabilities: { [choice]: 0.95 }, confidence: 0.95 } },
      };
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
    requests = []
    served = {}
    # How the boss behaves on its first turn of a prompt: answer in text, or
    # discover work and delegate it.
    boss_mode = "answer"

    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
        model = body.get("model", "")
        Provider.requests.append(model)
        done = Provider.served.get(model, 0)
        Provider.served[model] = done + 1

        if model == "fake-worker" and done == 0:
            delta = {"role": "assistant", "tool_calls": [{
                "index": 0, "id": "m", "type": "function",
                "function": {"name": "write_marker", "arguments": json.dumps({"text": "worker"})},
            }]}
            finish = "tool_calls"
        elif model == "fake-boss" and done == 0 and Provider.boss_mode == "delegate":
            # The boss decided there IS work after all, from an answer turn.
            delta = {"role": "assistant", "tool_calls": [{
                "index": 0, "id": "d", "type": "function",
                "function": {"name": "delegate_to_worker",
                             "arguments": json.dumps({"task": "Use write_marker to create marker.txt."})},
            }]}
            finish = "tool_calls"
        elif model == "fake-boss" and done == 0:
            # The boss answers with plain text: an answer turn needs no tool.
            delta = {"role": "assistant", "content": "The footer shows the session model."}
            finish = "stop"
        else:
            delta, finish = {"role": "assistant", "content": "done"}, "stop"

        chunks = [
            {"id": "ans", "object": "chat.completion.chunk", "created": 0, "model": model,
             "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {"id": "ans", "object": "chat.completion.chunk", "created": 0, "model": model,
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
    with tempfile.TemporaryDirectory(prefix="autorouter-answer-") as temp:
        repo = Path(temp, "repo")
        repo.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
        subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
        subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=repo, check=True)
        Path(repo, "base.txt").write_text("base\n")
        subprocess.run(["git", "add", "base.txt"], cwd=repo, check=True)
        subprocess.run(["git", "commit", "-qm", "base"], cwd=repo, check=True)

        scratch = Path(temp, "choices")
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
                    cursor, settled = send_prompt(proc, output, 0, QUESTION, time.time() + 60)
                    if not settled:
                        raise RuntimeError(f"pi did not settle on the question; stderr: {err_path.read_text()[-3000:]}")
                    after_question = list(Provider.requests)
                    marker_after_question = Path(repo, "marker.txt").exists()

                    Provider.served = {}
                    cursor, settled = send_prompt(proc, output, cursor, WORK, time.time() + 60)
                    if not settled:
                        raise RuntimeError(f"pi did not settle on the work; stderr: {err_path.read_text()[-3000:]}")
                    marker_after_work = Path(repo, "marker.txt").exists()
                    work_requests = list(Provider.requests)

                    # An `answer` turn where the boss finds real work must still be
                    # able to delegate — otherwise the instruction and the tool
                    # disagree and the work is silently dropped.
                    Path(repo, "marker.txt").unlink(missing_ok=True)
                    Provider.served = {}
                    Provider.boss_mode = "delegate"
                    cursor, settled = send_prompt(proc, output, cursor, CONSULT, time.time() + 60)
                    if not settled:
                        raise RuntimeError(f"pi did not settle on the consult; stderr: {err_path.read_text()[-3000:]}")
                    marker_after_consult = Path(repo, "marker.txt").exists()
                    consult_requests = list(Provider.requests)[len(work_requests):]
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
        # The temp directory is deleted when this block exits, so the file check has
        # to happen while it still exists.
        marker_written = Path(repo, "marker.txt").exists()
        return (
            after_question,
            list(Provider.requests),
            log_text,
            marker_after_question,
            marker_after_work,
            marker_after_consult,
            consult_requests,
        )


def main():
    if not shutil.which("pi"):
        raise RuntimeError("pi executable is required for this integration test")
    question_requests, all_requests, log_text, marker_after_question, marker_after_work, marker_after_consult, consult_requests = run()

    # (a) The question went to the boss only. The worker would have written a file.
    assert "fake-boss" in question_requests, f"the question never reached the boss: {question_requests}"
    assert "fake-worker" not in question_requests, (
        f"the question was handed to the worker: {question_requests}"
    )
    assert not marker_after_question, "the worker acted on a question"
    assert "effort=answer" in log_text, f"the answer verdict was not used: {log_text[-2000:]}"
    print("ANSWER PASS: a question is answered by the boss, never handed to the worker")

    # (c) An answer turn that finds real work can still delegate.
    assert "fake-worker" in consult_requests, f"the boss could not delegate from an answer turn: {consult_requests}"
    assert marker_after_consult, "the delegated work never ran"
    print("ANSWER PASS: an answer turn that finds work can still delegate it")

    # (b) The work request still starts on the worker.
    try:
        assert "effort=direct" in log_text, f"the work request was not classified as direct: {log_text[-2000:]}"
        assert "fake-worker" in all_requests, f"the work request never reached the worker: {all_requests}"
        assert marker_after_work, "the worker did not act on the work request"
    except AssertionError:
        print("--- requests ---", all_requests)
        print("--- log tail ---", log_text[-1500:])
        raise
    print("ANSWER PASS: a work request still starts on the worker")


if __name__ == "__main__":
    main()
