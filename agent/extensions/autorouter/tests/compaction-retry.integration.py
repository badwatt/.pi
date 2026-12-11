#!/usr/bin/env python3
"""Auto-compaction retries one synthetic length response and stores only the complete summary.

Loopback only: a tiny fake provider forces Pi's real threshold-driven compaction to
receive a `length` response followed by a successful summary. Run from this directory:
python tests/compaction-retry.integration.py
"""

import json
import os
import shutil
import signal
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SUMMARY_MARKER = "COMPLETE_COMPACTION_SUMMARY_MARKER"
PARTIAL_MARKER = "TRUNCATED_SUMMARY_MUST_NOT_PERSIST"

PLUGIN = r'''
export default (pi) => {
  const baseUrl = process.env.FAKE_BASE;
  const model = (id) => ({
    type: "chat", id, name: id, reasoning: true,
    thinkingLevelMap: { off: null, minimal: "minimal", low: "low", medium: "medium" },
    input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192, maxTokens: 2048,
  });
  pi.registerProvider("fake", {
    name: "Fake", baseUrl, apiKey: "loopback-only", api: "openai-completions",
    models: [model("fake-worker"), model("fake-boss")],
  });
  pi.registerProvider("fake-judge", {
    name: "Fake Judge", baseUrl, apiKey: "loopback-only",
    models: [{ type: "classifier", id: "mock", name: "Mock", api: "fake-classify", input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192 }],
    classifiers: { "fake-classify": { classify: async (_model, context) => {
      const answers = {};
      for (const [id] of Object.entries(context?.questions ?? {})) {
        answers[id] = id === "effort"
          ? { type: "choice", choice: "direct", probabilities: { direct: 0.99 }, confidence: 0.99 }
          : { type: "noul", noul: 0.99, probability: 0.99 };
      }
      return { api: "fake-classify", provider: "fake-judge", model: "mock", stopReason: "stop",
        timestamp: Date.now(), answers };
    } } },
  });
};
'''

class Provider(BaseHTTPRequestHandler):
    summary_requests = []
    task_prompts = []

    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
        messages = body.get("messages", [])
        text = "\n".join(str(message.get("content", "")) for message in messages)
        is_summary = "Create a factual session summary." in text
        if is_summary:
            Provider.summary_requests.append({
                "model": body.get("model"),
                "max_tokens": body.get("max_tokens", body.get("max_completion_tokens")),
                "prompt": text,
            })
            index = len(Provider.summary_requests)
            content = PARTIAL_MARKER if index == 1 else SUMMARY_MARKER
            finish = "length" if index == 1 else "stop"
        else:
            Provider.task_prompts.append(text)
            content, finish = "ack", "stop"

        self.send_response(200)
        if body.get("stream"):
            self.send_header("content-type", "text/event-stream")
            self.end_headers()
            prompt_tokens = max(1, len(text) // 4)
            completion_tokens = max(1, len(content) // 4)
            chunks = [
                {"id": "compact-test", "object": "chat.completion.chunk", "created": 0,
                 "model": body.get("model", "fake-worker"),
                 "choices": [{"index": 0, "delta": {"role": "assistant", "content": content}, "finish_reason": None}]},
                {"id": "compact-test", "object": "chat.completion.chunk", "created": 0,
                 "model": body.get("model", "fake-worker"),
                 "choices": [{"index": 0, "delta": {}, "finish_reason": finish}],
                 "usage": {"prompt_tokens": prompt_tokens, "completion_tokens": completion_tokens,
                           "total_tokens": prompt_tokens + completion_tokens}},
            ]
            payload = "".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks) + "data: [DONE]\n\n"
            self.wfile.write(payload.encode())
        else:
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({
                "id": "compact-test", "object": "chat.completion", "created": 0,
                "model": body.get("model", "fake-worker"),
                "choices": [{"index": 0, "message": {"role": "assistant", "content": content}, "finish_reason": finish}],
                "usage": {
                    "prompt_tokens": max(1, len(text) // 4),
                    "completion_tokens": max(1, len(content) // 4),
                    "total_tokens": max(2, len(text) // 4 + len(content) // 4),
                },
            }).encode())


def wait_for(proc, output, cursor, predicate, deadline):
    seen = None
    while time.time() < deadline and seen is None:
        output.flush()
        output.seek(cursor)
        lines = output.readlines()
        cursor = output.tell()
        for line in lines:
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if predicate(event):
                seen = event
        if proc.poll() is not None:
            break
        time.sleep(0.1)
    return cursor, seen


def rpc(proc, output, cursor, payload, command, timeout=60):
    proc.stdin.write(json.dumps(payload) + "\n")
    proc.stdin.flush()
    return wait_for(proc, output, cursor,
                    lambda event: event.get("type") == "response" and event.get("command") == command,
                    time.time() + timeout)


def run():
    with tempfile.TemporaryDirectory(prefix="autorouter-compact-") as temp:
        repo = Path(temp, "repo")
        repo.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
        subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
        subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=repo, check=True)
        Path(repo, "base.txt").write_text("base\n")
        subprocess.run(["git", "add", "base.txt"], cwd=repo, check=True)
        subprocess.run(["git", "commit", "-qm", "base"], cwd=repo, check=True)

        agent = Path(temp, "agent")
        agent.mkdir()
        (agent / "settings.json").write_text(json.dumps({
            "compaction": {"enabled": True, "reserveTokens": 6000, "keepRecentTokens": 128},
        }))
        cache = Path(temp, ".cache", ".pi", "autorouter")
        cache.mkdir(parents=True)
        (cache / "config.json").write_text(json.dumps({
            "enabled": True,
            "boss": {"models": [{"provider": "fake", "model": "fake-boss", "priority": 1}]},
            "worker": {"models": [{"provider": "fake", "model": "fake-worker", "priority": 1}]},
            "routing": {
                "classifier": {"mode": "decision", "models": [
                    {"provider": "fake-judge", "model": "mock", "priority": 1}], "timeoutMs": 3000},
                "minConfidence": 0.5, "maxRounds": 1, "maxAskBoss": 0,
                "review": {"onComplex": False, "simpleMinFiles": 0, "confidence": 0.7},
            },
            "ux": {"statusBar": False, "toast": False, "log": True},
        }))
        plugin = Path(temp, "provider.ts")
        plugin.write_text(PLUGIN)
        Provider.summary_requests = []
        Provider.task_prompts = []
        server = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        env = {**os.environ, "PI_CODING_AGENT_DIR": str(agent), "HOME": temp,
               "XDG_CACHE_HOME": str(Path(temp, ".cache")),
               "FAKE_BASE": f"http://127.0.0.1:{server.server_port}/v1"}
        rpc_path, err_path = Path(temp, "rpc.out"), Path(temp, "rpc.err")
        session_path = None
        try:
            with rpc_path.open("w+") as output, err_path.open("w+") as errors:
                proc = subprocess.Popen(
                    ["pi", "-e", str(ROOT / "index.ts"), "-e", str(plugin),
                     "--mode", "rpc", "--model", "fake/fake-worker"],
                    cwd=repo, env=env, stdin=subprocess.PIPE, stdout=output, stderr=errors, text=True)
                cursor = 0
                try:
                    for turn in range(1, 7):
                        message = f"Synthetic turn {turn}: " + ("context detail " * 420)
                        proc.stdin.write(json.dumps({"type": "prompt", "message": message}) + "\n")
                        proc.stdin.flush()
                        cursor, settled = wait_for(
                            proc, output, cursor,
                            lambda event: event.get("type") == "agent_settled",
                            time.time() + 90,
                        )
                        if not settled:
                            raise RuntimeError(f"Pi did not settle turn {turn}; stderr: {err_path.read_text()[-3000:]}")
                        if len(Provider.summary_requests) >= 2:
                            break
                    if len(Provider.summary_requests) != 2:
                        raise AssertionError(f"expected one length+success summary retry, got {len(Provider.summary_requests)}")
                    cursor, state = rpc(proc, output, cursor, {"type": "get_state"}, "get_state")
                    if not state or not state.get("success"):
                        raise RuntimeError(f"get_state failed: {state}")
                    session_path = Path(state["data"]["sessionFile"])
                finally:
                    proc.send_signal(signal.SIGINT)
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait()
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)

        entries = [json.loads(line) for line in session_path.read_text().splitlines() if line.strip()]
        compactions = [entry for entry in entries if entry.get("type") == "compaction"]
        return Provider.summary_requests, compactions, Provider.task_prompts, entries, err_path.read_text()


def main():
    if not shutil.which("pi"):
        raise RuntimeError("pi executable is required for this integration test")
    summaries, compactions, task_prompts, entries, log_text = run()
    assert len(summaries) == 2, f"expected exactly two summary attempts: {len(summaries)}"
    assert all(call["model"] == "fake-worker" for call in summaries), summaries
    caps = [call["max_tokens"] for call in summaries]
    assert caps[0] == caps[1] and caps[0] == 2048, f"retry changed output cap: {caps}"
    assert "Target at most 500 words" in summaries[1]["prompt"], "retry did not use the concise-summary instruction"
    assert any(SUMMARY_MARKER in prompt for prompt in task_prompts), "Pi did not resume the pending turn with the successful summary"
    assert len(compactions) == 1, f"expected one committed compaction, got {len(compactions)}"
    summary = compactions[0].get("summary", "")
    assert SUMMARY_MARKER in summary, f"complete retry was not persisted: {summary!r}"
    assert PARTIAL_MARKER not in summary, f"truncated first response was persisted: {summary!r}"
    kept_id = compactions[0].get("firstKeptEntryId")
    compaction_index = next(i for i, entry in enumerate(entries) if entry is compactions[0])
    assert kept_id and any(entry.get("id") == kept_id for entry in entries[:compaction_index]), (
        f"kept boundary does not resolve to an earlier session entry: {kept_id!r}"
    )
    print("AUTO-COMPACTION PASS: one length response retried; same model/cap; only complete summary persisted")


if __name__ == "__main__":
    main()
