# goal

Long-running goals for Pi: `/goal <text>` drafts a regular goal and `/sisyphus <text>` an
ordered one, with clarification, task planning, confirmation, persistent progress on disk,
and an optional independent completion auditor. There are only **two** Pi command roots:
`/goal` (no arguments opens the goal menu; subcommands cover everything else: `/goal direct
<text>`, `/goal tweak`, `/goal pause`, `/goal resume [text]`, `/goal clear`, `/goal delete`,
`/goal list`, `/goal status [verbose|health]`, `/goal refresh`, `/goal recovery [repair]`,
`/goal focus`, `/goal unfocus`, `/goal cancel`, `/goal settings [controls]`) and `/sisyphus`
(`/sisyphus <text>`, `/sisyphus direct <text>`). Any first word that is not a subcommand is
goal text: `/goal build the login page` starts that draft. Tools: `goal_questionnaire` and
the drafting/proposal tools.

**Vendored** from upstream (MIT, see `LICENSE`): its `extensions/` tree lives under
`extensions/` so it can be edited here. It was removed from the npm packages in
`settings.json`; this directory is the only copy Pi loads.

## Dialog replacement

goal's own questionnaire module (`extensions/questionnaire/`, `goal-dialog-fit.ts`,
`goal-dialog-controls.ts`) was deleted. Drafting questions and proposal confirmations now use
**the questionnaire extension's dialog**:

- `../questionnaire/lib/questionnaire/questionnaire-view.ts` — the view itself
  (tab strip, `ctrl+h`/`ctrl+l`/Tab switching, warning-coloured selected option, preview pane).
- `../questionnaire/lib/questionnaire/present.ts` — the dock-swapped component with
  accent borders, shared with `ask_user_question`.
- `../questionnaire/lib/questionnaire/dialogs.ts` — the per-question native-dialog
  fallback for non-TUI hosts.

`extensions/goal-questionnaire-adapter.ts` maps between goal's question/answer shapes and
the view's: `question.context` becomes the option preview, a context on a question with no
options is appended to its text, `recommended` pre-focuses the option and marks it `★`, and
goal options carry an empty description (the view skips that line). The auditor toggle that
used to be an inline key in the confirm dialog is now a second question, `auditor`, so the
shared view needs no extra widget. `extensions/goal-dialog-controls.ts` remains for the small
audit/task-list choice overlay (`widgets/choice-dialog.ts`), which still reads
`keybindings.dialog`.

## Settings

Goal settings stay in `~/.pi/agent/goal-settings.json` (and `.pi/goal-settings.json`
per project); the name is kept so existing configuration keeps working. The questionnaire no
longer reads `keybindings.dialog` — the shared view owns its keys (`Tab`/`ctrl+h`/`ctrl+l`
switch questions, arrows move, `enter` selects, `esc` cancels, `pgup`/`pgdn` scroll a
preview). `dialog` keys still apply to the choice overlay.

## Where goals live

By default each Pi **session** has its own goal pool under `<agent-dir>/goal-sessions/<sessionId>`
(ignored by git): a new session starts with no goals, and resuming the same session finds its
own again. When a goal draft is confirmed, the dialog also asks **Save this goal in the project
folder (.pi/goals)?** (pre-selected from the current setting): choosing yes switches to project
storage (and moves existing goals there); choosing no keeps them in the session. `/goal-settings`
also has a **store goals in project (.pi/goals)** option: enabling it
moves this session's goals (active files, archive, ledger) into the project's `.pi/goals`,
deletes the session copy, and writes `goalsInProject: true` to the project settings file, so
that project always stores goals there. Disabling moves them back into the current session's
pool and removes the project override. A `goalsRoot` / `PI_GOAL_ROOT` override still wins and
the toggle refuses to run while one is set.

Goals can be removed with `/goal-clear` (archives the current goal) or **`/goal-delete`**
(deletes the goal file permanently after confirmation; active and archived copies go).

## Tests

```sh
cd agent/extensions/goal
node --import ./tests/ts-resolve.mjs --test tests/*.test.ts
```

`tests/ts-resolve.mjs` maps the Pi packages (`@earendil-works/pi-{coding-agent,tui,ai}`,
`@mariozechner/pi-*`) and `typebox` to `tests/pi-stub.mjs`, and redirects the lazy
`goal-rpc` import used by the startup test so it does not pull the command/dialog graph
just to assert a no-op handler. The suite exercises the pure and storage/service modules
directly: command table and controls, i18n, settings (schema/files/resolve/mutate), startup
and user modules, record/policy/task modules, prompts and message parsing, scheduler rules
and state, accounting, watch/interruption, ledger
(validate/index/queries/reconstruct/checkpoint/store), activity derivation, goal
files/paths/locks/snapshots/migration, root resolution, storage toggle, pooling, reconcile,
compaction delta, detail pages, verify command, drafting, lifecycle, progress, cache stats,
prompt cache, auditor selector/prompt, widgets models/viewport/scroll/height, renderer
formatting, the questionnaire adapter, and the orchestration layers
(`goal-context-parts`, `goal-live-persist`, `goal-live-retention`, `goal-recovery`,
`goal-runtime`, `goal-service`, `goal-view`).

Coverage is measured with:

```sh
node --import ./tests/ts-resolve.mjs --test --experimental-test-coverage \
  --test-coverage-exclude='**/*.test.ts' --test-coverage-exclude='**/tests/*.mjs' \
  tests/*.test.ts
```

Every module loaded by the suite is at 100 % line coverage except the pre-existing
defensive catch at `extensions/storage/goal-files.ts:194-195` (`mergeGoalPromptFromDisk`
swallows any error from `resolveGoalPath`/`parseGoalFile`, which the safe-path check already
prevents). The `tests/*.mjs` helpers are stubs, not extension source.

Modules that import Pi packages at runtime and are not yet exercised by this suite remain
the extension entry (`goal.ts`), shell/engine, commands/events, auditor/oracle engines, tool
definitions and task tools, settings menu/dialogs, widgets renderers and draft prompts.
They load lazily behind the extension entry; testing them needs deeper Pi/TUI behaviour
stubs and is a follow-up.
