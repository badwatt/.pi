# autorouter

One session, two roles. A decision model picks who starts each user turn; the boss plans and, on failure only, reviews; the worker implements. The worker is the one that spends tokens — the boss is read-only.

```
prompt ──► classifier (decision model)
             ├── direct ─────────────────────────────► WORKER implements ──► done
             └── plan ──► BOSS plans ──delegate──► WORKER implements
                                 ▲                        │
                                 ├── review on error ◄────┤ (max `routing.maxRounds`)
                                 └────── ask_boss ◄───────┘ (max `routing.maxAskBoss`)
```

## What it does

- **Boss** runs with `read`, `grep`, `find`, `ls` plus three exits: `delegate_to_worker` (hand the work over), `ask_user` (I need something only you can answer — the turn ends), and `answer_here` (no code needed). It cannot edit, write or run anything: the tools are absent from the request and blocked if called anyway.
- **A boss that ended without delegating** is judged by the decision model, not by a text rule: a question or a proposal awaiting your decision (`"shall I…"`, `"if you want, I can…"`) stops the task and returns the turn to you, while a self-contained plan is handed to the worker. A doubtful or unavailable verdict keeps the turn with you — handing a question to the worker answers something nobody read, whereas stopping only asks you to continue. A boss that produced **no text at all** stops too: there is no plan to hand over.
- **Worker** runs with the session's own tool set (baseline captured at `session_start`), so it writes and tests as usual. **Pi's native compaction summaries** use the current physical session model, or the configured worker when the session is on `autorouter/auto`. Pi's custom compaction instructions, kept-entry boundary, split-turn prefix and cumulative file tracking are preserved. If a summary hits the output cap, autorouter retries once with a shorter summary request, the same output cap and lower reasoning effort where supported. A truncated summary is never committed; on other failures Pi's native summarizer remains the fallback.
- **Classifier** asks one `choice` question per turn with **three** answers: `direct` (work, the path is known), `plan` (work, but it needs direction first) and `answer` (nothing to execute: a question, an explanation, a review of what already exists). `answer` exists because a question is not a plan: without it the classifier had to call every question a plan, which mislabelled the turn, toasted "planning" over a reply, and mixed questions into the `plan` count of the accuracy line. Below `routing.minConfidence`, or when no classifier answers, it plans: a cheap read-only boss turn costs less than a worker run in the wrong direction — and a doubtful `answer` plans too, because swallowing work the user expected is worse than one extra boss turn. With no classifier configured at all (`mode: "off"` or an empty model list) that is the documented behaviour. A classifier that was **configured but never answered** is a different case: the router starts the turn on the worker instead, because a broken judge must not escalate every task to the boss for the length of a cooldown, and does it with one notice per session (`classifier unavailable — starting on the worker`). The failure review is still behind a worker that goes wrong. The question carries the conversation too — a bounded slice of the prior turns, with the first user message always kept — because "now add the test" cannot be classified on its own.
- **Review on failure**: when the worker's last tool result is an error, the boss gets one review turn, capped by `routing.maxRounds`. A later success clears the failure flag, so a single stumble does not trigger a review.
- **The worker can ask the boss** mid-task with `ask_boss` (a decision it should not make alone: an ambiguity, a risky choice). The boss answers and the answer travels back as the worker's next task; a boss that replies in plain text has its answer handed over automatically, and one that needs you escalates with `ask_user`. Bounded by `routing.maxAskBoss`, so a cheap worker cannot outsource its thinking.
- **Review of the changes** (no failure involved): when the worker finishes clean, the decision model answers one yes/no question about the changes, and the boss reviews when the answer is yes, doubtful, or missing. A worker that changed **nothing** is escalated to the next worker model once, and reviewed without asking anyone when that chain has no next model or the task already escalated. An optional `reviewer` chain takes all three review turns, so reviewing can run on a cheaper model than planning (see **Configuration**). Every text a reviewer is shown says how much was cut: a truncated diff ends with `… (N more characters truncated)`, so a partial view is never mistaken for the whole. The activity ledger recognizes `edit`/`write`, `ctx_edit`/`ctx_patch`, and command tools `bash`/`ctx_shell`/`shell`; for `ctx_patch`, `dry_run: true` is not counted. Command activity alone does not force review: git compares task-start and current working-tree bytes (staging/committing unchanged bytes is not a content change). The review prompt carries the request, plan, worker-edited paths, staged and unstaged diffs, and bounded text previews of new untracked regular files. Paths already dirty at task start are excluded from diff content; if a task changes one of those paths, the review is told the diff could not be isolated. With explicit file-edit activity, only named in-repository paths are diffed; concurrent unrelated files are not included. For command-only activity, new paths are labeled observed rather than proven worker edits. If either Git snapshot is unavailable, review is metadata-only. Binary, oversized, symlink, special, nested `.env`, and heuristically detected likely-secret files are not previewed; these checks do not guarantee secret detection. This avoids passing unrelated content off as worker changes. A diff that was already reviewed is not reviewed twice. If the boss rejects it and the worker's correction produces no verifiable tree change, the task stops with an explicit unresolved warning rather than being accepted. When the decision model is **off or cooling down** after a failure, the review falls back to the deterministic policy instead of sending every clean task to the boss for the whole cooldown (logged, and toasted once with `ux.toast`).
- **A worker that reports unverified work** can call `report_partial` with the reason and the exact checks that did not run. That is not a failure report: the review then judges **the gap** — the diff cannot answer whether the work runs — and the status bar shows `unverified`. A partial report outranks the "commands changed no content" shortcut, so a worker that ran a check, watched it fail for an environmental reason and changed nothing is still reviewed. The task is never presented as verified: the reviewer either gets the checks run, asks you for what is missing, or hands the result over saying what remains unproven.
- **A worker that produces nothing moves the chain.** A run that ends without editing a file or running a command is a silent no-op, so the router escalates once per task to the next model of the worker chain instead of re-delegating to the model that just did nothing. This happens **before** the "changed nothing" review: the first silent no-op is escalated, not reviewed; a second one, or a chain with no next model, falls through to that review.
- **Plan steps**: when the boss delegates a numbered task, the router parses its steps and the worker is asked to report each finished one with `[DONE:n]`. A worker that started reporting and left steps unmarked is reviewed **without consulting the decision model** (`worker left k/t plan steps unmarked — reviewing`); a worker that marked nothing at all leaves today's policy alone, so ignoring the protocol never makes every task pay for a review. The review prompt carries `Plan steps: [DONE] 1. … [ ] 2. …`, so the boss judges the open steps instead of hunting for them, and the work label shows `d/t`.
- **Your model comes back — and it is the one you picked.** `state.userModel` follows `/model`, model cycling and any `pi.setModel()` while the router is idle, so a switch you make between tasks is what the next task hands back. It used to be captured once at `session_start`, which meant the next task silently restored the model the session had started on. The `pi/defaultModel` alias is re-read at the start of every task too, so changing pi's default in `settings.json` takes effect without `/reload`; if that default is missing the alias is dropped from the chain and the router says so once instead of leaving the role with no model.
- **A reply to a parked task resumes it.** When the boss stops to ask you something, your next message is the **answer** and travels with the parked plan (`The user replied: …`); a bare go-ahead (`ok`, `sí`, `adelante`, `do it`) resumes the plan alone. Bare means the **whole** reply is go-ahead phrases: `ok, usa postgres` carries an answer and travels with the plan, so an approval that adds anything is never swallowed. Any reply resumes it — `/autorouter cancel` is how you discard it instead.
- **Escape parks the task.** An aborted run is not a finished one, so the router restores your model and tools that same turn, keeps the task parked for a reply, and does **not** review or continue what you cancelled.
- **Output margin**: on every request of a router-driven phase the output limit is trimmed so input plus output fit the window with `routing.outputMarginTokens` to spare (see the config notes below). The first request of a fresh session is the one exception: before any response pi has no context estimate, so there is nothing to correct.
- **Per-role accounting**: `/autorouter status` ends with one line — `boss 12.3k in/1.1k out $0.010 · worker 40k in/2k out $0.020 · switches 3 · decisions 2 · cost $0.030 · baseline $0.150 · saved $0.120 (80%)` — and `ux.log` prints it when a task ends. Only the roles that ran are listed; `switches` counts the times the model actually changed (every one of those lost the prompt cache) and `decisions` the classifier calls the router paid for (a request that is never made is not counted). A review run on the `reviewer` chain is billed to `reviewer`, not to `boss`, so a cheap reviewer does not inflate the boss's spend or distort the savings baseline. Money comes from Pi: each response arrives already priced from its model's catalog entry. **`baseline`** prices the same tokens at the boss chain head's rate — what this task would have cost running every turn on the model it would otherwise have used — so `saved` is the router's actual contribution, not a projection. When no price is known the baseline is omitted rather than invented, and `over baseline` is reported honestly when routing cost more than it saved. The state line separately shows `ask_boss=used/limit` (or `disabled`) and `automatic_reviews=N`; consultations do not count as reviews or classifier decisions. These task counters remain visible after completion and reset when a new task starts.
- **The verdict is scored**, not just counted: a second line reports `effort direct 5 (1 asked, 2 reviewed) · plan 2`. The two outcomes are kept apart because they mean different things: **asked** is a routing miss — the worker had to stop and ask the boss for a decision the task needed from the start — while **reviewed** is the verification policy working, which says nothing about the verdict. Only `asked` argues for a lower `minConfidence`; counting reviews as misrouting would make a cautious review policy look like a routing bug. `plan` never reports outcomes — it already started with the boss. The line also counts `answer`, so `plan` measures planning again instead of planning plus answering questions.
- **It also advises**: once at least 5 turns started `direct` and 40% of them had to ask, `/autorouter status` adds `💡 3/7 direct tasks had to ask the boss for a decision — consider raising routing.minConfidence`. It is a suggestion from the session's own evidence, not an automatic change; below that sample the ratio is noise and nothing is said.
- **Failover**: a credit/rate error on the role model benches it and continues the same task on the next model of that role's chain, once per run. **The first 429 is enough**: the router moves on at the first retry rather than letting pi spend its own retries on a model that just refused. That depends on recognizing the error, and the form pi uses for a response with no body — `429 status code (no body)` — used to go unrecognised, so a bare 429 cost four requests to the same model and no failover at all. Failover is recognized from the text and from either order of status code and word. **A model that fails stays dropped for the session.** The bench alone was not enough: it expires, and when it did the router went back to the head of the chain — the model that had just failed — while the one that worked was demoted again. A failure now drops the model until `/reload`, so the working model keeps the role. A success does **not** bring it back (`clearFailure` still clears the cooldown, but the drop stands). The one way a dropped model can run again is the "nothing else is usable" probe below, which asks the soonest-recovering entry for one request; otherwise it is out. `/autorouter reset` clears the drops and the cooldowns, which is the way back without losing the conversation, and a dead end whose cause is a drop says so — `the other worker model(s) were dropped after failing this session: … — /autorouter reset brings them back`. **The continuation costs nothing:** the failover model is switched in `agent_end`, but the message telling the task to continue is not queued there. Pi retries the failed request by itself, and a queued follow-up was delivered into that same retry, so the new model answered the failed turn twice — one measured turn of waste per failover. The message now waits for `agent_before_settle`, where `continue: true` makes pi send one request only if nothing else already did: when pi retried, the boundary stays silent and the turn is not paid twice; when pi did not retry (a billing wall is not retried), the boundary asks for exactly one. Nothing decides this by error code — only whether a run started on its own, which is why both cases are asserted in `tests/failover-continuation.integration.py`. The bench is proportional to the failure, not flat: a 5xx starts at 1 minute and climbs ×4 per repeat (1m → 4m → 16m → 1h → 4h, capped at 6h), a 429 starts at 16 minutes because a rate window outlives a minute, and a 402 holds the model for the whole 6h horizon since a billing wall does not clear on a timer. While a model is cooling the chains filter it out, so it is not retried in the background. A cooldown is only a prediction, though: when **every** entry of a role's chain is benched, the router probes the one that recovers soonest instead of refusing to work — one request, and a 2xx takes it off the bench through `after_provider_response` while a failure climbs the ladder. A 402 is never probed (an empty account does not refill by asking), and a probe only happens when no usable model is left, never as part of normal rotation. **A failover with nowhere to go says why**: when the failed model was the only usable entry, the task still stops, but the notice names the reason instead of repeating the provider's error — `no other model is in the worker chain — add one with /autorouter worker`, `the other worker model(s) are out of credit (402): …`, `every other worker model is cooling down — … recovers in N min`, or the entries are not in pi's catalog at all. Those are different problems, so they are not collapsed into one message. It is reported once, at `agent_settled`, because `agent_end` runs on every failed attempt and would repeat it on each one.

## Routing

The session runs on the virtual model **`autorouter/auto`**. Once per task the router selects it (`pi.setModel`); from then on pi asks `route()` which physical model should answer, and that is the only model choice inside a task. `route()` maps the phase to a role — `plan`/`review` go to the boss, `work` to the worker — a compaction summary (`reason: "direct"`) goes to the worker, and an automatic retry keeps the model it just used unless the failure was a credit or rate wall (402/429/5xx), in which case the next model of that role's chain takes over. A context overflow never switches and never benches: pi's own compact-and-retry keeps the model and its prompt cache.

The phase travels as router state on the session branch, so it survives compaction and follows `/tree` navigation. The footer shows the routed model next to `auto`, and `/session` lists the cost per physical model. When the task ends, your own model and tools come back.

If `autorouter/auto` is not selectable (a pi without virtual models), the router logs once and falls back to switching the physical model itself — the pre-migration behaviour.

## Per-model reasoning effort

Each boss or worker chain entry can set its own Pi thinking level. The same physical model can therefore use a different level in each role, and every failover entry carries its own setting:

```json
{
  "boss": { "models": [{ "provider": "openai", "model": "gpt-5", "priority": 1, "thinkingLevel": "high" }] },
  "worker": { "models": [{ "provider": "openai", "model": "gpt-5", "priority": 1, "thinkingLevel": "low" }] }
}
```

In `/autorouter`, select a boss/worker entry and press `e` to cycle through `inherit` and levels the selected model's catalog metadata supports. The `pi/defaultModel` alias uses the currently configured physical default's capabilities while keeping the alias in the saved chain; if that default cannot be resolved, `e` can still clear an existing override to `inherit`. A missing `thinkingLevel` preserves Pi's existing request-level choice; older configuration files need no migration. If a hand-edited/stale level is no longer supported, autorouter falls back to that inherited choice, and Pi applies the physical model's own mapping.

## Configuration

`~/.cache/.pi/autorouter/config.json` (or `<cwd>/.pi/autorouter.json`, which wins). `$XDG_CACHE_HOME` is honoured when set. The pre-change location `~/.pi/agent/autorouter.json` is still read as a fallback, and the next save writes the new path. `enabled` defaults to `false`; enable per session with `/autorouter on` or `Ctrl+Shift+R`.

```json
{
  "enabled": false,
  "boss":   { "models": [{ "provider": "openai-codex", "model": "gpt-6.2-astra", "priority": 1 }] },
  "worker": { "models": [{ "provider": "openrouter", "model": "deepseek/deepseek-v4.1-flash-1017", "priority": 1 }] },
  "reviewer": { "models": [{ "provider": "openrouter", "model": "anthropic/claude-haiku", "priority": 1 }] },
  "routing": {
    "classifier": {
      "mode": "decision",
      "models": [{ "provider": "openrouter", "model": "cloudflare/clef", "priority": 1 }],
      "timeoutMs": 5000
    },
    "minConfidence": 0.5,
    "maxRounds": 2,
    "maxAskBoss": 2,
    "review": { "onComplex": true, "simpleMinFiles": 0, "confidence": 0.7 },
    "outputMarginTokens": 65536
  },
  "ux": { "statusBar": true, "toast": true, "log": false }
}
```

- Chains are priority-ordered; the router takes the first usable model and skips models in cooldown.
- `reviewer` is **optional** and left out by default. When present it takes the three review turns — a failed worker run, the review of the changes, and the worker's `ask_boss` — so planning can stay on an expensive model while reviewing runs on a cheap one. Planning always stays on `boss`, and the worker always runs on `worker`. A `reviewer` that is configured but has nothing usable (every entry benched, or none in the catalog) **skips the review** and says so: after a failed worker run the task is parked for you (`reviewer unavailable — reply to continue`), and after clean work it ends with `changes not reviewed`. It never falls back to the boss, because reviewing on the model you just excluded is not the review you asked for, and it never invents an approval.
- A `reviewer` that shares a model with the `worker` **reviews its own code**, which defeats the point of the split; `/autorouter status` and every save warn about it (`reviewer shares a model with boss or worker`). It is a warning, not a refusal — the configuration is yours.
- A model may appear in both chains: the phases then differ only in tool set and instruction, which is all the boss/worker split needs.
- `classifier.mode: "off"` plans every turn. `models: []` behaves the same way.
- `routing.review` decides when a *clean* worker run is reviewed: `onComplex` (default `true`) asks the decision model about tasks that started on the boss; `simpleMinFiles` (default `0`, off) also asks about simple tasks that edited that many files or more. `confidence` (default `0.7`) is how sure a "no" must be before it is believed — below it the answer counts as doubtful and the review happens anyway. It has its own bar because the effort threshold (0.5) would accept a coin flip.
- `routing.maxAskBoss` (default `2`) caps worker → boss questions per task; `0` disables `ask_boss` and the worker decides on its own.
- A numeric setting that is not a number falls back to its default instead of disabling the cap it controls: `rounds >= NaN` is always false, so a typo like `"two"` in `maxRounds` used to make the review loop unbounded.
- `routing.outputMarginTokens` (default `65536`, `0` disables) is the headroom held under the routed model's window when the request's output limit is trimmed. Pi asks for `max_tokens = min(model maxTokens, window - its own input estimate)` and keeps nothing back for that estimate being low, so an expanded image is enough to make the provider reject the whole request with `context_length_exceeded`. Trimming never raises a limit, and it gives up — leaving pi's own compaction to act — when less than 1024 tokens would remain, because a response trimmed to nothing is worse than an honest "session too long".
- **Commands alone are not a change.** The review is triggered by files edited through `edit`/`write`; a worker that only ran commands is reviewed only when the working tree actually changed (so `sed -i` counts, and a `git commit` does not). That is what stopped administrative tasks from being sent off for a code review.
- The parked model used when a task is interrupted lives in `~/.cache/.pi/autorouter/state.json`; it is consumed (deleted) when the next session reads it.

## Commands and the menu

`/autorouter` with no arguments opens the configuration menu — the equivalent of `/router config`, in the TUI:

```
autorouter — configuration
▸ 🧠 Boss chain  (1)
  🦾 Worker chain  (2)
  🔎 Reviewer chain (optional)  (0)
  🎛  Routing  (0.50 · 2 round(s))
  🧭 Classifier  (1 model(s))
  🎨 UX  (status toast)
  💾 Save & exit
  🚫 Discard & exit
```

The reviewer section starts empty and adding the first model is what creates the key; deleting the last one removes it again, so "no reviewer" and "a reviewer with nothing in it" never get confused — the second one means the review is skipped. Opening the section says what the empty chain means, because that is the one place the rows cannot show it:

```
🔎 Reviewer chain (optional)
→ + add model…

  no model here: the boss chain reviews
```

| Key | Action |
|---|---|
| `h` / `j` / `k` / `l` | move left / down / up / open; arrows and Ctrl+h/j/k/l are aliases |
| `Enter` | open or activate the selected row; add the selected model in the picker |
| `d` | delete the selected chain entry |
| `e` | cycle selected chain entry's effort through inherit and catalog-supported levels |
| `J` / `K` | move the selected entry down / up (priority follows position) |
| `Esc` | back one level, submenu to section list. It never leaves the menu: choose **Save & exit** or **Discard & exit**, so an accidental keystroke cannot throw the session's edits away |

In the model picker, ordinary letters—including `h/j/k/l`—type into the filter; use the arrow keys to move through results, Enter to add, Backspace to edit the filter, and Esc to return. Routing values can still be adjusted with Enter and the existing decrement key.

Arrow keys remain movement aliases. Everything edits a working copy: only `💾 Save & exit` writes the file. Adding a model opens a filterable list of the models the session can actually use.

Other subcommands:

| Command | Effect |
|---|---|
| `/autorouter status` | Enabled state, chains, current phase and the task's token ledger |
| `/autorouter on` / `off` | Enable or disable (disabling restores your model) |
| `Ctrl+Shift+R` | Toggle autorouter; disabling restores your model and reports the new state |
| `/autorouter boss <provider/model>` | Put a model at the head of the boss chain |
| `/autorouter worker <provider/model>` | Same for the worker chain |
| `/autorouter cancel` | Discard a parked task (after an abort or a boss question) |

## Notes

- This is the only model router in the repo: it must not run alongside another one, because both drive the session model and the tool set.
- Handoff is not a model switch: the session runs on the virtual model `autorouter/auto`, and `route()` picks the physical model per request. See **Routing**.
- `ask_boss` is a real boss turn with the whole session behind it, which is why `maxAskBoss` is small: the worker is told to use it for decisions, not for progress reports.
- Code layout: `index.ts` wires the hooks (routing, review, handoff), `tools.ts` holds the four tools, `commands.ts` the `/autorouter` command and menu, `git.ts` the working-tree probing, `decision.ts` the one decision-model transport, `ledger.ts` the per-role accounting, `router.ts` the pure virtual-model policy, `chains.ts` the pure chain/output-limit policy, and `phases.ts` the pure state machine.
- A model entry is checked against the session catalog before it is saved (`/autorouter boss|worker` refuses an unknown one; the menu warns), and the session's tool set is recaptured at the start of every task, so a `/tools` change between tasks reaches the worker.
- **`[DONE:n]`** is how the worker reports a finished plan step (`[DONE:1]`, `[done 2]`, `[DONE 3]`). The markers only count when the delegated task is numbered — a free-text task has no steps to track — and are read from the assistant's text **and** thinking blocks, because a reasoning model puts them in the thinking.
- The phase instruction is appended to pi's own system prompt per request, so the boss and the worker never see each other's rules.
- **The boss asks with the questionnaire when the session has it.** `ask_user` (this extension's own) is one free-text question; `ask_user_question` from the ask-user-question extension renders options and returns the choice inside the same turn. When the session knows the latter, it replaces the former in the boss's tool set and the instruction names it — offering both left the model picking the weaker tool, and a paragraph explaining the difference costs bytes on every request. Measured: the boss request declares `["ask_user_question"]` and the prompt names it, with no mention of `ask_user`.
- **The session's tool set is learned from pi's catalog, not from the active set.** A boss phase leaves the read-only set active, and learning the baseline from there recorded `edit`/`write`/`bash` as absent — so turning the router off handed back a session that could not write. `baselineToolSet` (`src/toolset.ts`) keeps the previous baseline whenever the catalog knows write tools the active set lacks, and otherwise takes the active set minus the router's own tools.
- **It publishes whether it is on, separately from what it is doing.** `autorouter-enabled` is set while the router is enabled and cleared when it is off, and a change emits `autorouter:enabled` on pi's bus. The label key only lives for the duration of a phase, so anything watching for "autorouter is in play" flickered with every task; the status value alone is not enough either, because changing it does not repaint another extension's bar.
- **It announces the model it is about to use.** `route()` emits `autorouter:model` with `{ provider, id }` on pi's event bus whenever the dispatched model changes — including a 429 failover. Other extensions have no other way to know before the response arrives: the `usage` extension uses it to switch its gauges immediately, instead of sitting on the dead provider for as long as the replacement takes to answer.
- **Non-interactive runs are not routed.** `pi -p` and JSON mode have no UI, and they are scripts rather than conversations: the router stands down completely — no classification, no chains, no review, no status — and the call uses the model pi was asked for, which is the configured default unless `--model` says otherwise. A resumed session that still had `autorouter/auto` selected is put back on the default when such a run starts, because `route()` would otherwise answer the one-shot call.
- **Pi owns its own retries.** `agent_end` stands down when Pi is going to retry the run (`willRetry`), so the router does not queue a second continuation or bench a model twice; a credit/rate failure is failed over by `route()` on the retry instead. A context overflow is left entirely to Pi's compact-and-retry, and the "too long for this model" notice now waits for `agent_settled` — it only appears once Pi has given up recovering, not while it is still trying.

Run the unit tests with `node --import ./tests/ts-resolve.mjs --test tests/*.test.ts` from this directory. The `--import` hook maps the `./x.js` specifiers that pi's bundler resolves to the `.ts` files beside them, which node's type stripping does not do; without it a test can only import modules that have no runtime sibling imports, and `prompts.ts` could not be tested at all. `tests/prompts.test.ts` also holds the **prompt byte budget**: the phase instruction is appended to pi's system prompt on every request of a router phase, so each block has a ceiling measured against a fixed state (~5% headroom) and a rule that grows has to earn it.

Loopback-only fake-provider integrations are `python tests/<name>.integration.py`; `./tests/run-integrations.sh` runs all of them in sequence with a per-test timeout and prints a summary (exit status is 0 only when every one passed). They verify scoped review requests, configured/inherited fallback effort, the ask_boss → boss answer → worker continuation (including `maxAskBoss: 0`), that a dead classifier starts on the worker while `mode: "off"` still plans, that an all-benched chain is probed once and cleared by its 2xx while a chain with a fallback never asks the benched model, which model takes a review turn (and that an unusable reviewer is never replaced by the boss), that unverified work is reviewed as a gap with its unrun checks named, that a silent worker escalates to the next model of its chain or falls through to the review when there is none, and that the classifier is given the prior conversation while a `direct` that needed the boss is scored as an escalation — no external API involved.
