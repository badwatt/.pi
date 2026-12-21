# goal

Long-running goals for Pi: `/goal` drafts a regular goal and `/sisyphus` an ordered one, with
clarification, task planning, confirmation, persistent progress on disk, and an optional
independent completion auditor. Commands: `/goal`, `/sisyphus`, `/goal-direct`, `/sisyphus-direct`,
`/goal-tweak`, `/goal-pause`, `/goal-resume`, `/goal-clear`, `/goal-list`, `/goal-status`,
`/goal-refresh`, `/goal-recovery`, `/goal-focus`, `/goal-unfocus`, `/goal-settings`,
`/goal-cancel`. Tools: `goal_questionnaire` and the drafting/proposal tools.

**Vendored** from the npm package `pi-goal-x@0.37.1` (MIT, see `LICENSE`): its `extensions/`
tree lives under `extensions/` so it can be edited here. The npm entry was removed from
`settings.json`; this directory is the only copy Pi loads.

## Dialog replacement

pi-goal-x's own questionnaire module (`extensions/questionnaire/`, `goal-dialog-fit.ts`,
`goal-dialog-controls.ts`) was deleted. Drafting questions and proposal confirmations now use
**ask-user-question's dialog**:

- `../ask-user-question/lib/questionnaire/questionnaire-view.ts` — the view itself
  (tab strip, `ctrl+h`/`ctrl+l`/Tab switching, warning-coloured selected option, preview pane).
- `../ask-user-question/lib/questionnaire/present.ts` — the dock-swapped component with
  accent borders, shared with `ask_user_question`.
- `../ask-user-question/lib/questionnaire/dialogs.ts` — the per-question native-dialog
  fallback for non-TUI hosts.

`extensions/goal-questionnaire-adapter.ts` maps between pi-goal-x's question/answer shapes and
the view's: `question.context` becomes the option preview, a context on a question with no
options is appended to its text, `recommended` pre-focuses the option and marks it `★`, and
goal options carry an empty description (the view skips that line). The auditor toggle that
used to be an inline key in the confirm dialog is now a second question, `auditor`, so the
shared view needs no extra widget. `extensions/goal-dialog-controls.ts` remains for the small
audit/task-list choice overlay (`widgets/choice-dialog.ts`), which still reads
`keybindings.dialog`.

## Settings

Goal settings stay in `~/.pi/agent/pi-goal-x-settings.json` (and `.pi/pi-goal-x-settings.json`
per project); the name is kept so existing configuration keeps working. The questionnaire no
longer reads `keybindings.dialog` — the shared view owns its keys (`Tab`/`ctrl+h`/`ctrl+l`
switch questions, arrows move, `enter` selects, `esc` cancels, `pgup`/`pgdn` scroll a
preview). `dialog` keys still apply to the choice overlay.
